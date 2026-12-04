/* ==========================================================================
   controlelabprotese-api — Cloudflare Worker (D1 + R2) — multi-laboratório
   --------------------------------------------------------------------------
   Bindings necessários (Settings → Bindings do Worker):
     DB      → D1 database  "controlelabprotese-db"
     BUCKET  → R2 bucket    "controlelabprotese-anexos"
   Variáveis (Settings → Variables and Secrets):
     AUTH_SECRET     (Secret)  texto longo aleatório para assinar os tokens
     ALLOWED_ORIGINS (Text)    ex.: https://pedrosindeaux-dot.github.io

   Perfis:
     master    → gerencia os laboratórios (clientes do sistema). Sem laboratório.
     admin     → administra o próprio laboratório
     recepcao  → entrada e envio de trabalhos
     tecnico   → execução dos trabalhos
   Todos os dados (exceto `laboratorios` e o usuário master) têm `laboratorio_id`
   e cada usuário só enxerga os registros do próprio laboratório.
   ========================================================================== */

const TOKEN_HORAS = 24 * 7;
const MAX_ANEXO_BYTES = 10 * 1024 * 1024;
const SENHA_PADRAO = '123456';            // usada no reset de senha (troca obrigatória no próximo login)
const MASTER_LOGIN = 'controlelabprotesemaster';

/* Colunas permitidas por tabela (camelCase no app ⇄ snake_case no D1). */
const TABELAS = {
  usuarios: { cols: ['id', 'nome', 'login', 'senhaHash', 'perfil', 'ativo', 'trocarSenha', 'createdAt', 'updatedAt'], bool: ['ativo', 'trocarSenha'] },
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
const TABELAS_LAB = ['anexos', 'etapas_concluidas', 'trabalho_eventos', 'trabalhos', 'pacientes', 'clientes', 'etapas', 'usuarios'];
const COLS_LAB = ['nome', 'responsavel', 'documento', 'telefone', 'email', 'observacoes'];

/* Referências que precisam pertencer ao mesmo laboratório. */
const REFS = { clienteId: 'clientes', pacienteId: 'pacientes', etapaId: 'etapas', trabalhoId: 'trabalhos' };

/* Quem pode escrever em cada tabela (leitura: qualquer usuário do laboratório). */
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

/* Etapas criadas automaticamente em cada laboratório novo (o admin pode editar). */
const ETAPAS_PADRAO = [
  ['Grade', 40, 120, 0], ['Mont. Dentes', 60, 180, 0], ['Acrilização', 50, 150, 0],
  ['Plano de Cera', 20, 60, 0], ['Conserto', 30, 90, 1], ['Ajustes', 15, 50, 0],
];

/* ---------------- utilitários ---------------- */
const snake = (s) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const nowISO = () => new Date().toISOString();
const novoId = (p) => `${p}_${crypto.randomUUID()}`;

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function deRow(tabela, row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v;
  const bools = tabela === 'laboratorios' ? [] : TABELAS[tabela].bool;
  for (const b of bools) if (b in out && out[b] !== null) out[b] = !!out[b];
  delete out.laboratorioId;
  if (tabela === 'usuarios') delete out.senhaHash;
  return out;
}
function paraColunas(tabela, obj) {
  const def = TABELAS[tabela];
  const cols = [], vals = [];
  for (const c of def.cols) {
    if (!(c in obj) || obj[c] === undefined) continue;
    let v = obj[c];
    if (def.bool.includes(c) || typeof v === 'boolean') v = v ? 1 : 0;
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
function validarLogin(login) {
  const l = String(login || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,}$/.test(l)) throw new HttpError(400, 'Usuário: mínimo 3 caracteres (letras, números, ponto, hífen).');
  return l;
}
function validarNovaSenha(s) {
  if (String(s || '').length < 6) throw new HttpError(400, 'A nova senha deve ter pelo menos 6 caracteres.');
  if (s === SENHA_PADRAO) throw new HttpError(400, 'Escolha uma senha diferente da senha padrão.');
}

async function criarToken(env, u) {
  const payload = b64urlTxt(JSON.stringify({ uid: u.id, exp: Date.now() + TOKEN_HORAS * 3600e3 }));
  return payload + '.' + await hmac(env.AUTH_SECRET, payload);
}

/** Carrega usuário + laboratório e valida se o acesso está liberado. */
async function carregarUsuario(env, row) {
  if (!row) throw new HttpError(401, 'Usuário não encontrado.');
  if (!row.ativo) throw new HttpError(403, 'Este acesso está desativado. Procure o administrador.');
  const usuario = deRow('usuarios', row);
  usuario.laboratorioId = row.laboratorio_id || null;
  if (row.perfil !== 'master') {
    const lab = row.laboratorio_id
      ? await env.DB.prepare('SELECT id, nome, status FROM laboratorios WHERE id = ?').bind(row.laboratorio_id).first()
      : null;
    if (!lab) throw new HttpError(403, 'Laboratório não encontrado. Entre em contato com o suporte.');
    if (lab.status !== 'ativo') throw new HttpError(403, 'O acesso deste laboratório está suspenso. Entre em contato com o suporte.');
    usuario.laboratorioNome = lab.nome;
  }
  return usuario;
}
async function lerToken(env, req) {
  const h = req.headers.get('Authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [payload, sig] = tok.split('.');
  if (!payload || !sig || sig !== await hmac(env.AUTH_SECRET, payload)) throw new HttpError(401, 'Sessão inválida. Entre novamente.');
  const { uid, exp } = JSON.parse(deB64url(payload));
  if (Date.now() > exp) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
  const row = await env.DB.prepare('SELECT * FROM usuarios WHERE id = ?').bind(uid).first();
  try { return await carregarUsuario(env, row); }
  catch (e) { throw new HttpError(401, e.message); }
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

/* ---------------- usuário master (criado no primeiro acesso) ---------------- */
let masterVerificado = false;
async function garantirMaster(env) {
  if (masterVerificado) return;
  const existe = await env.DB.prepare("SELECT id FROM usuarios WHERE perfil = 'master' LIMIT 1").first();
  if (!existe) {
    const t = nowISO();
    await env.DB.prepare('INSERT INTO usuarios (id,laboratorio_id,nome,login,senha_hash,perfil,ativo,trocar_senha,created_at,updated_at) VALUES (?,NULL,?,?,?,?,1,1,?,?)')
      .bind(novoId('usr'), 'Master', MASTER_LOGIN, await hashSenha(SENHA_PADRAO), 'master', t, t).run();
  }
  masterVerificado = true;
}

/* ---------------- regras de negócio ---------------- */
async function validarTrabalho(user, metodo, atual, body) {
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
/** Garante que clienteId/pacienteId/etapaId/trabalhoId pertencem ao laboratório do usuário. */
async function verificarRefs(env, labId, row) {
  for (const [campo, tabela] of Object.entries(REFS)) {
    if (!row[campo]) continue;
    const ok = await env.DB.prepare(`SELECT 1 FROM ${tabela} WHERE id = ? AND laboratorio_id = ?`).bind(row[campo], labId).first();
    if (!ok) throw new HttpError(400, `Referência inválida (${campo}).`);
  }
}

/* ---------------- autenticação ---------------- */
async function login(env, req) {
  const { login, senha } = await req.json();
  const row = await env.DB.prepare('SELECT * FROM usuarios WHERE lower(login) = lower(?)').bind(String(login || '').trim()).first();
  if (!row) throw new HttpError(401, 'Usuário não encontrado.');
  if (row.senha_hash !== await hashSenha(String(senha || ''))) throw new HttpError(401, 'Senha incorreta.');
  const usuario = await carregarUsuario(env, row);
  return json({ token: await criarToken(env, usuario), usuario });
}
async function trocarMinhaSenha(env, req, user) {
  const { senhaAtual, novaSenha } = await req.json();
  const row = await env.DB.prepare('SELECT senha_hash FROM usuarios WHERE id = ?').bind(user.id).first();
  if (row.senha_hash !== await hashSenha(String(senhaAtual || ''))) throw new HttpError(400, 'A senha atual está incorreta.');
  validarNovaSenha(novaSenha);
  await env.DB.prepare('UPDATE usuarios SET senha_hash = ?, trocar_senha = 0, updated_at = ? WHERE id = ?')
    .bind(await hashSenha(novaSenha), nowISO(), user.id).run();
  return json({ ...user, trocarSenha: false });
}

/* ---------------- CRUD do laboratório ---------------- */
async function crud(env, req, user, tabela, id, url) {
  if (user.perfil === 'master') throw new HttpError(403, 'O usuário master acessa apenas a gestão de laboratórios.');
  const def = TABELAS[tabela];
  const lab = user.laboratorioId;
  const m = req.method;
  const buscar = (rid) => env.DB.prepare(`SELECT * FROM ${tabela} WHERE id = ? AND laboratorio_id = ?`).bind(rid, lab).first();

  if (m === 'GET') {
    if (id) {
      const row = deRow(tabela, await buscar(id));
      if (!row) throw new HttpError(404, 'Registro não encontrado.');
      return json(ocultar(tabela, row, user));
    }
    const where = ['laboratorio_id = ?'], binds = [lab];
    for (const [k, v] of url.searchParams) {
      if (def.cols.includes(k)) { where.push(`${snake(k)} = ?`); binds.push(v); }
    }
    const { results } = await env.DB.prepare(`SELECT * FROM ${tabela} WHERE ${where.join(' AND ')}`).bind(...binds).all();
    return json(results.map((r) => ocultar(tabela, deRow(tabela, r), user)));
  }

  if (!ESCRITA[tabela].includes(user.perfil)) throw new HttpError(403, 'Seu perfil não tem permissão para esta ação.');

  if (m === 'POST') {
    const body = await req.json();
    const t = nowISO();
    const row = { ...body, id: novoId(tabela.slice(0, 3)), createdAt: body.createdAt || t, updatedAt: t };
    await verificarRefs(env, lab, row);
    if (tabela === 'usuarios') {
      if (!['admin', 'recepcao', 'tecnico'].includes(row.perfil)) throw new HttpError(400, 'Perfil inválido.');
      row.login = validarLogin(row.login);
      if (!row.senhaHash) throw new HttpError(400, 'Defina uma senha.');
      row.trocarSenha = true; // o novo usuário troca a senha no primeiro acesso
    }
    if (tabela === 'trabalhos') {
      await validarTrabalho(user, 'POST', null, row);
      row.numero = ((await env.DB.prepare('SELECT MAX(numero) AS n FROM trabalhos WHERE laboratorio_id = ?').bind(lab).first('n')) || 0) + 1;
      row.status = 'a_comecar';
    }
    if (tabela === 'etapas_concluidas') {
      // Valores sempre calculados no servidor (o Técnico não recebe custo/faturamento).
      const trab = await env.DB.prepare('SELECT * FROM trabalhos WHERE id = ? AND laboratorio_id = ?').bind(row.trabalhoId, lab).first();
      if (!trab) throw new HttpError(404, 'Trabalho não encontrado.');
      const etp = await env.DB.prepare('SELECT * FROM etapas WHERE id = ? AND laboratorio_id = ?').bind(trab.etapa_id, lab).first();
      row.etapaId = trab.etapa_id;
      row.geraCobranca = trab.gera_cobranca !== 0;
      row.custo = etp ? Number(etp.custo) || 0 : 0;
      row.faturamento = trab.gera_cobranca === 0 ? 0 : (etp ? Number(etp.faturamento) || 0 : 0);
      row.tecnicoId = user.id; row.tecnicoNome = user.nome;
    }
    const { cols, vals } = paraColunas(tabela, row);
    cols.push('laboratorio_id'); vals.push(lab);
    await env.DB.prepare(`INSERT INTO ${tabela} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals).run();
    return json(deRow(tabela, await buscar(row.id)), 201);
  }

  if (!id) throw new HttpError(400, 'Informe o id.');
  const atualRaw = await buscar(id);
  if (!atualRaw) throw new HttpError(404, 'Registro não encontrado.');
  const atual = deRow(tabela, atualRaw);

  if (m === 'PATCH') {
    const body = await req.json();
    delete body.id; delete body.createdAt; delete body.numero;
    await verificarRefs(env, lab, body);
    if (tabela === 'trabalhos') await validarTrabalho(user, 'PATCH', atual, body);
    if (tabela === 'usuarios') {
      if (body.perfil && !['admin', 'recepcao', 'tecnico'].includes(body.perfil)) throw new HttpError(400, 'Perfil inválido.');
      if (body.login) body.login = validarLogin(body.login);
      if (body.senha) body.senhaHash = await hashSenha(body.senha);
      if (body.senhaHash && id !== user.id) body.trocarSenha = true; // senha definida pelo admin → troca no próximo acesso
      if (id === user.id && body.ativo === false) throw new HttpError(400, 'Você não pode desativar o próprio acesso.');
    }
    body.updatedAt = nowISO();
    const { cols, vals } = paraColunas(tabela, body);
    await env.DB.prepare(`UPDATE ${tabela} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND laboratorio_id = ?`).bind(...vals, id, lab).run();
    return json(deRow(tabela, await buscar(id)));
  }

  if (m === 'DELETE') {
    if (tabela === 'trabalhos') await validarTrabalho(user, 'DELETE', atual);
    if (tabela === 'usuarios') throw new HttpError(403, 'Usuários não são excluídos; desative o acesso.');
    if (tabela === 'anexos' && atual.r2Key) await env.BUCKET.delete(atual.r2Key);
    await env.DB.prepare(`DELETE FROM ${tabela} WHERE id = ? AND laboratorio_id = ?`).bind(id, lab).run();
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

/* ---------------- anexos (R2) ---------------- */
async function uploadAnexo(env, req, user) {
  if (!ESCRITA.anexos.includes(user.perfil)) throw new HttpError(403, 'Sem permissão para anexar.');
  const lab = user.laboratorioId;
  const fd = await req.formData();
  const trabalhoId = String(fd.get('trabalhoId') || '');
  const arquivo = fd.get('arquivo');
  if (!trabalhoId || !arquivo || typeof arquivo === 'string') throw new HttpError(400, 'Arquivo ou trabalho ausente.');
  const tipo = arquivo.type || 'application/octet-stream';
  if (!/^image\//.test(tipo) && tipo !== 'application/pdf') throw new HttpError(400, 'Use apenas imagem ou PDF.');
  if (arquivo.size > MAX_ANEXO_BYTES) throw new HttpError(413, `Arquivo acima de ${MAX_ANEXO_BYTES / 1024 / 1024} MB.`);
  const existe = await env.DB.prepare('SELECT id FROM trabalhos WHERE id = ? AND laboratorio_id = ?').bind(trabalhoId, lab).first();
  if (!existe) throw new HttpError(404, 'Trabalho não encontrado.');
  const id = novoId('anx');
  const r2Key = `laboratorios/${lab}/trabalhos/${trabalhoId}/${id}`;
  await env.BUCKET.put(r2Key, arquivo.stream(), { httpMetadata: { contentType: tipo }, customMetadata: { nome: arquivo.name || '' } });
  const t = nowISO();
  const row = { id, trabalhoId, nome: arquivo.name || 'anexo', mimeType: tipo, tamanho: arquivo.size, armazenamento: 'r2', r2Key, anexoUrl: `/api/anexos/${id}/arquivo`, createdAt: t, updatedAt: t };
  const { cols, vals } = paraColunas('anexos', row);
  cols.push('laboratorio_id'); vals.push(lab);
  await env.DB.prepare(`INSERT INTO anexos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals).run();
  return json(row, 201);
}
async function baixarAnexo(env, user, id) {
  const a = await env.DB.prepare('SELECT * FROM anexos WHERE id = ? AND laboratorio_id = ?').bind(id, user.laboratorioId).first();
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
  // Chaves por laboratório (ex.: "lab_x:seqTrabalho"). O número do trabalho é calculado no servidor.
  const k = `${user.laboratorioId || 'master'}:${chave}`;
  if (req.method === 'GET') {
    const v = await env.DB.prepare('SELECT valor FROM meta WHERE chave = ?').bind(k).first('valor');
    return json({ chave, valor: v == null ? null : JSON.parse(v) });
  }
  if (req.method === 'PUT') {
    if (!['admin', 'recepcao'].includes(user.perfil)) throw new HttpError(403, 'Sem permissão.');
    const { valor } = await req.json();
    await env.DB.prepare('INSERT INTO meta (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor')
      .bind(k, JSON.stringify(valor)).run();
    return json({ chave, valor });
  }
  throw new HttpError(405, 'Método não suportado.');
}

/* ==========================================================================
   ÁREA MASTER — gestão dos laboratórios (clientes do sistema)
   ========================================================================== */
async function master(env, req, user, partes) {
  if (user.perfil !== 'master') throw new HttpError(403, 'Acesso restrito ao usuário master.');
  const m = req.method;
  const [, , recurso, labId, sub, uid, acao] = partes; // /api/master/laboratorios/:id/usuarios/:uid/:acao
  if (recurso !== 'laboratorios') throw new HttpError(404, 'Rota não encontrada.');

  const getLab = async (id) => {
    const l = await env.DB.prepare('SELECT * FROM laboratorios WHERE id = ?').bind(id).first();
    if (!l) throw new HttpError(404, 'Laboratório não encontrado.');
    return l;
  };

  // GET /api/master/laboratorios
  if (!labId && m === 'GET') {
    const { results } = await env.DB.prepare(`
      SELECT l.*,
        (SELECT COUNT(*) FROM usuarios u WHERE u.laboratorio_id = l.id) AS total_usuarios,
        (SELECT COUNT(*) FROM trabalhos t WHERE t.laboratorio_id = l.id) AS total_trabalhos,
        (SELECT COUNT(*) FROM trabalhos t WHERE t.laboratorio_id = l.id AND t.status <> 'enviado') AS trabalhos_abertos,
        (SELECT MAX(t.created_at) FROM trabalhos t WHERE t.laboratorio_id = l.id) AS ultimo_trabalho_em,
        (SELECT u.login FROM usuarios u WHERE u.laboratorio_id = l.id AND u.perfil = 'admin' ORDER BY u.created_at LIMIT 1) AS admin_login
      FROM laboratorios l ORDER BY l.nome COLLATE NOCASE`).all();
    return json(results.map((r) => deRow('laboratorios', r)));
  }

  // POST /api/master/laboratorios  → cria laboratório + admin inicial + etapas padrão
  if (!labId && m === 'POST') {
    const b = await req.json();
    const nome = String(b.nome || '').trim();
    if (!nome) throw new HttpError(400, 'Informe o nome do laboratório.');
    const adminNome = String(b.adminNome || '').trim() || 'Administrador';
    const adminLogin = validarLogin(b.adminLogin);
    if (await env.DB.prepare('SELECT 1 FROM usuarios WHERE lower(login) = ?').bind(adminLogin).first()) {
      throw new HttpError(409, 'Já existe um usuário com esse login. Escolha outro (ex.: admin.nomedolab).');
    }
    const t = nowISO();
    const id = novoId('lab');
    const stmts = [
      env.DB.prepare(`INSERT INTO laboratorios (id, ${COLS_LAB.join(',')}, status, created_at, updated_at) VALUES (?, ${COLS_LAB.map(() => '?').join(',')}, 'ativo', ?, ?)`)
        .bind(id, ...COLS_LAB.map((c) => (c === 'nome' ? nome : String(b[c] || '').trim())), t, t),
      env.DB.prepare('INSERT INTO usuarios (id,laboratorio_id,nome,login,senha_hash,perfil,ativo,trocar_senha,created_at,updated_at) VALUES (?,?,?,?,?,\'admin\',1,1,?,?)')
        .bind(novoId('usr'), id, adminNome, adminLogin, await hashSenha(SENHA_PADRAO), t, t),
    ];
    ETAPAS_PADRAO.forEach(([n, custo, fat, perg], i) => stmts.push(
      env.DB.prepare('INSERT INTO etapas (id,laboratorio_id,nome,ordem,custo,faturamento,pergunta_cobranca,ativo,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,?,?)')
        .bind(novoId('etp'), id, n, i + 1, custo, fat, perg, t, t)));
    await env.DB.batch(stmts);
    return json(deRow('laboratorios', await getLab(id)), 201);
  }

  if (!labId) throw new HttpError(405, 'Método não suportado.');
  const lab = await getLab(labId);

  // PATCH /api/master/laboratorios/:id  → editar dados e/ou status (ativo | suspenso)
  if (!sub && m === 'PATCH') {
    const b = await req.json();
    const sets = [], vals = [];
    for (const c of COLS_LAB) if (c in b) { sets.push(`${c} = ?`); vals.push(String(b[c] ?? '').trim()); }
    if ('nome' in b && !String(b.nome || '').trim()) throw new HttpError(400, 'Informe o nome do laboratório.');
    if ('status' in b) {
      if (!['ativo', 'suspenso'].includes(b.status)) throw new HttpError(400, 'Status inválido.');
      sets.push('status = ?'); vals.push(b.status);
    }
    if (!sets.length) throw new HttpError(400, 'Nada para alterar.');
    sets.push('updated_at = ?'); vals.push(nowISO());
    await env.DB.prepare(`UPDATE laboratorios SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, labId).run();
    return json(deRow('laboratorios', await getLab(labId)));
  }

  // DELETE /api/master/laboratorios/:id  → apaga TUDO do laboratório (dados + arquivos no R2)
  if (!sub && m === 'DELETE') {
    const b = await req.json().catch(() => ({}));
    if (String(b.confirmarNome || '').trim() !== lab.nome) throw new HttpError(400, 'Digite o nome exato do laboratório para confirmar.');
    const { results } = await env.DB.prepare('SELECT r2_key FROM anexos WHERE laboratorio_id = ? AND r2_key IS NOT NULL').bind(labId).all();
    for (const a of results) await env.BUCKET.delete(a.r2_key);
    await env.DB.batch([
      ...TABELAS_LAB.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE laboratorio_id = ?`).bind(labId)),
      env.DB.prepare('DELETE FROM meta WHERE chave LIKE ?').bind(`${labId}:%`),
      env.DB.prepare('DELETE FROM laboratorios WHERE id = ?').bind(labId),
    ]);
    return json(null);
  }

  // GET /api/master/laboratorios/:id/usuarios
  if (sub === 'usuarios' && !uid && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM usuarios WHERE laboratorio_id = ? ORDER BY perfil, nome').bind(labId).all();
    return json(results.map((r) => deRow('usuarios', r)));
  }

  if (sub === 'usuarios' && uid) {
    const u = await env.DB.prepare('SELECT * FROM usuarios WHERE id = ? AND laboratorio_id = ?').bind(uid, labId).first();
    if (!u) throw new HttpError(404, 'Usuário não encontrado neste laboratório.');
    // POST .../usuarios/:uid/resetar-senha → senha padrão + troca obrigatória
    if (acao === 'resetar-senha' && m === 'POST') {
      await env.DB.prepare('UPDATE usuarios SET senha_hash = ?, trocar_senha = 1, ativo = 1, updated_at = ? WHERE id = ?')
        .bind(await hashSenha(SENHA_PADRAO), nowISO(), uid).run();
      return json({ ok: true, senhaPadrao: SENHA_PADRAO });
    }
    // PATCH .../usuarios/:uid  { ativo }
    if (!acao && m === 'PATCH') {
      const b = await req.json();
      await env.DB.prepare('UPDATE usuarios SET ativo = ?, updated_at = ? WHERE id = ?').bind(b.ativo ? 1 : 0, nowISO(), uid).run();
      return json(deRow('usuarios', await env.DB.prepare('SELECT * FROM usuarios WHERE id = ?').bind(uid).first()));
    }
  }
  throw new HttpError(404, 'Rota não encontrada.');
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
      if (partes[0] !== 'api') return json({ app: 'controlelabprotese-api', ok: true });
      await garantirMaster(env);
      let res;
      if (partes[1] === 'auth' && partes[2] === 'login' && req.method === 'POST') {
        res = await login(env, req);
      } else {
        const user = await lerToken(env, req);
        if (partes[1] === 'me' && !partes[2] && req.method === 'GET') res = json(user);
        else if (partes[1] === 'me' && partes[2] === 'senha' && req.method === 'POST') res = await trocarMinhaSenha(env, req, user);
        else if (partes[1] === 'master') res = await master(env, req, user, partes);
        else if (user.perfil === 'master') throw new HttpError(403, 'O usuário master acessa apenas a gestão de laboratórios.');
        else if (partes[1] === 'meta' && partes[2]) res = await meta(env, req, user, partes[2]);
        else if (partes[1] === 'anexos' && partes[2] === 'upload' && req.method === 'POST') res = await uploadAnexo(env, req, user);
        else if (partes[1] === 'anexos' && partes[3] === 'arquivo' && req.method === 'GET') res = await baixarAnexo(env, user, partes[2]);
        else if (TABELAS[partes[1]]) res = await crud(env, req, user, partes[1], partes[2], url);
        else throw new HttpError(404, 'Rota não encontrada.');
      }
      for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const status = e.status || 500;
      let msg = e.message || 'Erro interno.';
      if (/row write limit|exceeded/i.test(msg)) msg = 'Limite do Cloudflare D1 atingido. Tente novamente mais tarde.';
      if (/UNIQUE constraint failed: usuarios.login/.test(msg)) msg = 'Já existe um usuário com esse login.';
      return json({ erro: msg }, status, headers);
    }
  },
};
