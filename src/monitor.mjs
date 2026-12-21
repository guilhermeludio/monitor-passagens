// Monitor de passagens Curitiba → Madrid / Barcelona / Paris (e a volta).
// Uso:  node src/monitor.mjs --trechos ida|volta|ambos  |  --teste  |  --resumo
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { oneWayUrl } from './gflights.mjs';
import { notify } from './notify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOMES = { MAD: 'Madrid', BCN: 'Barcelona', PAR: 'Paris', CWB: 'Curitiba' };
// Paris: na SerpApi usa o código do Google da cidade (todos os aeroportos); se não funcionar, cai para CDG.
const PARIS_CIDADE = '/m/05qtj';
// Nos links do Google Flights, Paris = Charles de Gaulle + Orly juntos.
const AEROPORTOS_LINK = { PAR: ['CDG', 'ORY'] };
const aeroLink = (c) => (Array.isArray(c) ? c.flatMap(aeroLink) : AEROPORTOS_LINK[c] || c);
const DIAS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

// ---------- utilidades ----------
export const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const diffDays = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86_400_000);
export const fmtData = (iso) => { const d = new Date(`${iso}T12:00:00Z`); return `${DIAS[d.getUTCDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}`; };
export const brl = (v) => `R$ ${Math.round(v).toLocaleString('pt-BR')}`;
const nome = (c) => NOMES[c] || c;
const mesAtual = (now) => now.toISOString().slice(0, 7);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// ---------- SerpApi ----------
export class Budget {
  constructor(state, limite, now) { this.state = state; this.limite = limite; this.mes = mesAtual(now); state.uso ??= {}; }
  get usadas() { return this.state.uso[this.mes] || 0; }
  pode(n) { return this.usadas + n <= this.limite; }
  conta() { this.state.uso[this.mes] = this.usadas + 1; }
}

const ERRO_CHAVE = /run out of searches|out of searches|invalid api key|plan.*(limit|exceeded)|account.*(suspended|disabled|deleted)/i;

/**
 * Várias chaves da SerpApi (SERPAPI_KEY, SERPAPI_KEY_2, ...). Usa primeiro a que tem mais saldo
 * e passa para a próxima se uma acabar ou der erro de chave.
 */
export class KeyPool {
  constructor(keys) { this.keys = keys.map((key, i) => ({ key, nome: i === 0 ? 'SERPAPI_KEY' : `SERPAPI_KEY_${i + 1}`, left: null, ok: true })); }
  static fromEnv(env) {
    const keys = [env.SERPAPI_KEY, env.SERPAPI_KEY_2, env.SERPAPI_KEY_3].filter(Boolean);
    return new KeyPool([...new Set(keys)]);
  }
  get size() { return this.keys.length; }
  async atualizarSaldos(fetchImpl) {
    for (const k of this.keys) k.left = await saldoSerpApi(k.key, fetchImpl);
    // mais saldo primeiro; saldo desconhecido (null) fica depois dos conhecidos
    this.keys.sort((a, b) => (b.left ?? -1) - (a.left ?? -1));
  }
  get totalLeft() { const vals = this.keys.map((k) => k.left).filter((v) => v != null); return vals.length ? vals.reduce((a, b) => a + b, 0) : null; }
  atual() { return this.keys.find((k) => k.ok && (k.left == null || k.left > 0)); }
  descartar(k, motivo, log) { k.ok = false; log?.(`ℹ ${k.nome} fora de uso nesta execução (${motivo}).`); }
}

/** Uma busca no calendário do Google Flights (só ida): devolve { 'YYYY-MM-DD': preço }. */
export async function calendario({ from, to, start, end, adults, pool, budget, log, fetchImpl = fetch, noites = null }) {
  if (!budget.pode(1)) throw new Error(`limite mensal de buscas atingido (${budget.usadas}/${budget.limite})`);
  for (;;) {
    const k = pool.atual();
    if (!k) throw new Error('nenhuma chave da SerpApi com buscas disponíveis (run out of searches)');
    const params = new URLSearchParams({
      engine: 'google_flights_calendar', type: noites ? '1' : '2',
      departure_id: from, arrival_id: to,
      date_range_start: start, date_range_end: end,
      currency: 'BRL', gl: 'br', hl: 'en', adults: String(adults), api_key: k.key,
    });
    if (noites) params.set('round_trip_days', String(noites));
    const res = await fetchImpl(`https://serpapi.com/search.json?${params}`, { signal: AbortSignal.timeout(120_000) });
    const data = await res.json().catch(() => ({}));
    if (data.error && ERRO_CHAVE.test(data.error)) { pool.descartar(k, data.error, log); continue; }
    budget.conta();
    if (k.left != null) k.left -= 1;
    // "sem resultados" não é erro: só não há voos/preços para essa busca
    if (data.error && /hasn't returned any results|no results/i.test(data.error)) { log?.(`ℹ Sem resultados: ${from} → ${to}${noites ? ` (ida e volta ${noites} noites)` : ''}.`); return {}; }
    if (data.error) throw new Error(data.error);
    if (!res.ok) throw new Error(`SerpApi respondeu ${res.status}`);
    const out = {};
    for (const p of data.prices || []) {
      if (!(p?.outbound_date && typeof p.price === 'number' && p.price > 0)) continue;
      // ida e volta: guarda também a data de volta; só ida: só o preço
      out[p.outbound_date] = noites ? { price: p.price, volta: p.return_date || addDays(p.outbound_date, noites) } : p.price;
    }
    return out;
  }
}

/**
 * Busca um período para cada cidade (uma busca por cidade: o calendário não aceita várias juntas).
 * Devolve { melhor: { 'YYYY-MM-DD': { price, city } }, falhas: [texto] } com o menor preço de cada dia.
 * Se uma cidade falhar, segue com as outras; só dá erro se todas falharem.
 */
export async function buscarPeriodo({ kind, origem, destinos, start, end, ctx }) {
  const { state, log } = ctx;
  const melhor = {};
  const falhas = [];
  const junta = (precos, city) => {
    for (const [d, price] of Object.entries(precos)) if (!melhor[d] || price < melhor[d].price) melhor[d] = { price, city };
  };
  const rota = (id) => (kind === 'ida' ? { from: origem, to: id } : { from: id, to: origem });
  const limite = (e) => /limite mensal|nenhuma chave/.test(e.message);

  for (const city of destinos) {
    try {
      if (city !== 'PAR') { junta(await calendario({ ...rota(city), start, end, ...ctx.api }), city); continue; }
      // Paris: tenta a cidade inteira; se der erro ou vier vazio, tenta só CDG e lembra a escolha.
      const id = state.paris_id || PARIS_CIDADE;
      let precos = null;
      try { precos = await calendario({ ...rota(id), start, end, ...ctx.api }); }
      catch (e) { if (limite(e) || id === 'CDG') throw e; log(`ℹ Paris (cidade inteira) deu erro: ${e.message}. Tentando só CDG.`); }
      if (id !== 'CDG' && (!precos || !Object.keys(precos).length)) {
        const cdg = await calendario({ ...rota('CDG'), start, end, ...ctx.api });
        if (Object.keys(cdg).length) { state.paris_id = 'CDG'; log('ℹ Paris passa a ser buscada pelo aeroporto CDG.'); precos = cdg; }
        else precos = precos || {};
      }
      junta(precos, city);
    } catch (e) {
      if (limite(e)) throw e;
      falhas.push(`${nome(city)}: ${e.message}`);
      log(`✖ ${kind} ${nome(city)}: ${e.message}`);
    }
  }
  if (falhas.length === destinos.length) throw new Error(falhas.join(' | '));
  return { melhor, falhas };
}

// ---------- análise ----------
export function melhoresCombinacoes(ida, volta, minD, maxD) {
  const porIda = [];
  for (const [d, a] of Object.entries(ida)) {
    let best = null;
    for (let k = minD; k <= maxD; k++) {
      const v = addDays(d, k);
      const b = volta[v];
      if (b && (!best || a.price + b.price < best.total)) best = { ida: d, volta: v, noites: k, total: a.price + b.price, idaP: a, voltaP: b };
    }
    if (best) porIda.push(best);
  }
  return porIda.sort((x, y) => x.total - y.total);
}

const ordenar = (obj) => Object.entries(obj).map(([date, v]) => ({ date, ...v })).sort((a, b) => a.price - b.price);

function linkTrecho(kind, origem, date, city, destinos) {
  const dest = aeroLink(city || destinos);
  return kind === 'ida' ? oneWayUrl(origem, dest, date) : oneWayUrl(dest, origem, date);
}

/** Decide o que merece alerta, sem repetir o que já foi avisado (a não ser que caia mais). */
export function escolherAlertas({ origem, ida, volta, combos, alvos, state, realertar }) {
  state.alertados ??= {};
  const novos = { ida: [], volta: [], total: [] };
  const vistos = new Set();
  const checa = (key, price, alvo, item, lista) => {
    vistos.add(key);
    if (price > alvo.bom) { delete state.alertados[key]; return; }
    const ultimo = state.alertados[key];
    if (ultimo == null || price <= ultimo - realertar) {
      lista.push({ ...item, promo: price <= alvo.promo });
      state.alertados[key] = price;
    }
  };
  for (const x of ordenar(ida)) checa(`${origem}|ida|${x.date}`, x.price, alvos.ida, x, novos.ida);
  for (const x of ordenar(volta)) checa(`${origem}|volta|${x.date}`, x.price, alvos.volta, x, novos.volta);
  for (const c of combos) checa(`${origem}|total|${c.ida}|${c.volta}`, c.total, alvos.total, c, novos.total);
  // limpa avisos antigos dessa origem que não apareceram mais
  for (const k of Object.keys(state.alertados)) if (k.startsWith(`${origem}|`) && !vistos.has(k)) delete state.alertados[k];
  return novos;
}

function linhaTrecho(kind, origem, x, destinos, comLink) {
  const cidade = x.city ? ` (${nome(x.city)})` : '';
  const linha = `${x.promo ? '🔥 ' : '• '}${fmtData(x.date)}: *${brl(x.price)}*${cidade}`;
  return comLink ? `${linha}\n  ${linkTrecho(kind, origem, x.date, x.city, destinos)}` : linha;
}

export function montarAlerta({ origem, novos, destinos }) {
  const n = novos.ida.length + novos.volta.length + novos.total.length;
  if (!n) return null;
  const temPromo = [...novos.ida, ...novos.volta, ...novos.total].some((x) => x.promo);
  const partes = [`✈️ *${temPromo ? 'PROMOÇÃO' : 'Preço bom'}* · saindo de ${nome(origem)}`];
  if (novos.total.length) {
    const lst = novos.total.slice(0, 3).map((c) =>
      `${c.promo ? '🔥 ' : '• '}*${brl(c.total)}* = ida ${fmtData(c.ida)} ${brl(c.idaP.price)}${c.idaP.city ? ` (${nome(c.idaP.city)})` : ''} + volta ${fmtData(c.volta)} ${brl(c.voltaP.price)}${c.voltaP.city ? ` (${nome(c.voltaP.city)})` : ''} · ${c.noites} noites`);
    partes.push(`*Ida + volta*\n${lst.join('\n')}`);
  }
  if (novos.ida.length) partes.push(`*Ida* ${origem} → ${destinos.map(nome).join('/')}\n${novos.ida.slice(0, 3).map((x, i) => linhaTrecho('ida', origem, x, destinos, i === 0)).join('\n')}${novos.ida.length > 3 ? `\n  (+${novos.ida.length - 3} dias abaixo do alvo)` : ''}`);
  if (novos.volta.length) partes.push(`*Volta* ${destinos.map(nome).join('/')} → ${origem}\n${novos.volta.slice(0, 3).map((x, i) => linhaTrecho('volta', origem, x, destinos, i === 0)).join('\n')}${novos.volta.length > 3 ? `\n  (+${novos.volta.length - 3} dias abaixo do alvo)` : ''}`);
  partes.push('Confira no Google Flights antes de comprar: o preço muda rápido.');
  return partes.join('\n\n');
}

function resumoOrigem(origem, snap) {
  if (!snap) return `*${nome(origem)}*: ainda sem dados.`;
  const top = (lst) => lst.slice(0, 3).map((x) => `${fmtData(x.date)} ${brl(x.price)}${x.city ? ` (${nome(x.city)})` : ''}`).join(' · ') || '—';
  const b = snap.melhorTotal;
  return [
    `*Saindo de ${nome(origem)}* (atualizado ${snap.quando.slice(8, 10)}/${snap.quando.slice(5, 7)})`,
    `Ida mais barata: ${top(snap.idaTop)}`,
    `Volta mais barata: ${top(snap.voltaTop)}`,
    b ? `Melhor ida + volta: *${brl(b.total)}* (ida ${fmtData(b.ida)} + volta ${fmtData(b.volta)}, ${b.noites} noites)` : 'Melhor ida + volta: —',
  ].join('\n');
}

export function montarResumo(state, config, quota, now = new Date(), limite = null) {
  const partes = ['📊 *Resumo semanal das passagens*', `Ida entre ${fmtData(config.ida.de)} e ${fmtData(config.ida.ate)}, volta ${config.volta.dias_min} a ${config.volta.dias_max} dias depois.`];
  const origens = Object.keys(state.ultimo || {}).filter((o) => config.origens[o]);
  for (const o of origens.length ? origens : ['CWB']) partes.push(resumoOrigem(o, state.ultimo?.[o]));
  const mes = now.toISOString().slice(0, 7);
  partes.push(`Buscas usadas este mês: ${state.uso?.[mes] || 0} de ${limite ?? config.limite_buscas_mes}${quota != null ? ` (a SerpApi diz que restam ${quota} somando as chaves)` : ''}.`);
  return partes.join('\n\n');
}

async function saldoSerpApi(apiKey, fetchImpl) {
  try {
    const r = await fetchImpl(`https://serpapi.com/account.json?api_key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(20_000) });
    const d = await r.json();
    return d.total_searches_left ?? d.plan_searches_left ?? null;
  } catch { return null; }
}

// ---------- execução ----------
export async function run({ argv = process.argv.slice(2), env = process.env, fetchImpl = fetch, now = new Date(), root = ROOT, log = console.log } = {}) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const config = readJson(path.join(root, 'config.json'), null);
  if (!config) throw new Error('config.json não encontrado ou inválido');
  const stateFile = path.join(root, 'state', 'state.json');
  const state = readJson(stateFile, {});
  const save = () => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n'); };
  const send = (t, meta = {}) => notify(t, { env, fetchImpl, log, meta });

  // Mantém o repositório "vivo" para o GitHub não pausar o agendamento.
  state.ultima_execucao = now.toISOString();

  if (argv.includes('--teste')) {
    const ok = await send(`✅ Teste do monitor de passagens: se você recebeu isso, os avisos estão funcionando!\n\nIda ${fmtData(config.ida.de)} a ${fmtData(config.ida.ate)}, volta ${config.volta.dias_min}-${config.volta.dias_max} dias depois, saindo de ${nome(arg('--origem') || 'CWB')}.`, { title: 'Teste do monitor de passagens', priority: 4, tags: 'white_check_mark' });
    save();
    if (!ok.length) throw new Error('nenhuma mensagem foi entregue');
    return { teste: true };
  }

  const pool = KeyPool.fromEnv(env);
  if (!pool.size) throw new Error('Falta o Secret SERPAPI_KEY');
  const fetchSerp = fetchImpl;
  // limite_buscas_mes vale por chave (ex.: 240 x 2 chaves = 480)
  const limite = config.limite_buscas_mes * pool.size;

  if (argv.includes('--resumo')) {
    await pool.atualizarSaldos(fetchSerp);
    await send(montarResumo(state, config, pool.totalLeft, now, limite), { title: 'Resumo semanal das passagens', priority: 3, tags: 'bar_chart' });
    save();
    return { resumo: true };
  }

  const origem = (arg('--origem') || 'CWB').toUpperCase();
  const oc = config.origens[origem];
  if (!oc) throw new Error(`Origem ${origem} não está no config.json`);
  const trechos = (arg('--trechos') || 'ambos').toLowerCase();
  if (!['ida', 'volta', 'ambos'].includes(trechos)) throw new Error(`--trechos ${trechos} não existe (use ida, volta ou ambos)`);
  const buscaIda = trechos === 'ida' || trechos === 'ambos';
  const buscaVolta = trechos === 'volta' || trechos === 'ambos';
  const porTrecho = config.destinos.length;
  const precisa = (buscaIda ? porTrecho : 0) + (buscaVolta ? porTrecho : 0);

  // Ritmo do mês: não deixa gastar antes da hora (sobra margem para testes manuais).
  {
    const diasNoMes = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const permitido = Math.ceil(limite * now.getUTCDate() / diasNoMes) + 12;
    const usadas = state.uso?.[mesAtual(now)] || 0;
    if (usadas >= permitido && !argv.includes('--forcar')) {
      log(`Pulando: ${usadas} buscas já usadas este mês (ritmo permite ${permitido} até hoje).`);
      save();
      return { origem, pulou: true };
    }
  }

  // Confere o saldo real das chaves (essa consulta não gasta busca).
  await pool.atualizarSaldos(fetchSerp);
  if (pool.totalLeft != null && pool.totalLeft < precisa) {
    const e = new Error(`a SerpApi está quase sem buscas (restam ${pool.totalLeft} somando as chaves). O monitor volta quando o plano renovar.`);
    const hoje = now.toISOString().slice(0, 10);
    if (state.ultimo_erro_avisado !== hoje) { state.ultimo_erro_avisado = hoje; await send(`⚠️ ${e.message}`, { title: 'Monitor de passagens sem buscas', priority: 3, tags: 'warning' }); }
    save();
    throw e;
  }

  const budget = new Budget(state, limite, now);
  const ctx = { state, log, api: { adults: config.adultos || 1, pool, budget, log, fetchImpl: fetchSerp } };
  // Aviso (1x por mês) quando o uso passa de 80% do limite, só para ter noção.
  const aviso80 = async () => {
    const mes = mesAtual(now);
    const pct = budget.usadas / budget.limite;
    if (pct >= 0.8 && state.aviso_80 !== mes) {
      state.aviso_80 = mes;
      const saldos = pool.keys.map((k) => `${k.nome}: ${k.left ?? '?'}`).join(' · ');
      await send(`📈 O monitor já usou ${budget.usadas} de ${budget.limite} buscas deste mês (${Math.round(pct * 100)}%).\n\nSaldo na SerpApi: ${saldos}.\n\nNada a fazer: se chegar no limite, ele para sozinho e volta no mês seguinte.`, { title: 'Monitor de passagens: 80% das buscas do mês', priority: 3, tags: 'chart_with_upwards_trend' });
    }
  };

  const voltaDe = addDays(config.ida.de, config.volta.dias_min);
  const voltaAte = addDays(config.ida.ate, config.volta.dias_max);

  // Preços completos guardados: um trecho buscado agora + o outro da última busca.
  state.precos ??= {};
  const guardado = (state.precos[origem] ??= {});
  // limpeza do que não existe mais (ida e volta direto e São Paulo)
  delete guardado.rt; delete guardado.rt_quando; delete guardado.rt_noites; delete state.combinado;
  delete state.precos.GRU; delete state.ultimo?.GRU; delete state.historico?.GRU;
  if (state.ultimo?.[origem]) { delete state.ultimo[origem].idaVoltaDireto; delete state.ultimo[origem].idaVoltaDireto_quando; }
  for (const k of Object.keys(state.alertados || {})) if (k.includes('|rt|') || k.startsWith('GRU|')) delete state.alertados[k];

  const avisarErro = async (e) => {
    log(`✖ Erro nas buscas: ${e.message}`);
    const hoje = now.toISOString().slice(0, 10);
    if (state.ultimo_erro_avisado !== hoje) {
      state.ultimo_erro_avisado = hoje;
      await send(`⚠️ O monitor de passagens (${nome(origem)}) não conseguiu buscar preços: ${e.message}`, { title: 'Monitor de passagens com erro', priority: 3, tags: 'warning' });
    }
    save();
  };

  const falhas = [];
  try {
    if (buscaIda) {
      const r = await buscarPeriodo({ kind: 'ida', origem, destinos: config.destinos, start: config.ida.de, end: config.ida.ate, ctx });
      guardado.ida = r.melhor; guardado.ida_quando = now.toISOString(); falhas.push(...r.falhas.map((f) => `ida ${f}`));
    }
    if (buscaVolta) {
      const r = await buscarPeriodo({ kind: 'volta', origem, destinos: config.destinos, start: voltaDe, end: voltaAte, ctx });
      guardado.volta = r.melhor; guardado.volta_quando = now.toISOString(); falhas.push(...r.falhas.map((f) => `volta ${f}`));
    }
  } catch (e) {
    await avisarErro(e);
    throw e;
  }
  if (falhas.length) await avisarErro(new Error(`algumas cidades falharam, o resto foi buscado normalmente (${falhas.join(' | ')})`));
  const ida = guardado.ida || {};
  const volta = guardado.volta || {};

  const combos = melhoresCombinacoes(ida, volta, config.volta.dias_min, config.volta.dias_max);
  const snap = {
    quando: now.toISOString(),
    idaTop: ordenar(ida).slice(0, 5),
    voltaTop: ordenar(volta).slice(0, 5),
    melhorTotal: combos[0] ? { ida: combos[0].ida, volta: combos[0].volta, noites: combos[0].noites, total: combos[0].total } : null,
    dias_com_preco: { ida: Object.keys(ida).length, volta: Object.keys(volta).length },
    ida_quando: guardado.ida_quando || null,
    volta_quando: guardado.volta_quando || null,
    trechos,
  };
  state.ultimo ??= {};
  state.ultimo[origem] = snap;
  state.historico ??= {};
  (state.historico[origem] ??= []).push({ quando: snap.quando, ida: snap.idaTop[0]?.price ?? null, volta: snap.voltaTop[0]?.price ?? null, total: snap.melhorTotal?.total ?? null });
  state.historico[origem] = state.historico[origem].slice(-200);
  log(`${nome(origem)} (${trechos}): ${snap.dias_com_preco.ida} dias de ida e ${snap.dias_com_preco.volta} de volta com preço. Ida mín ${snap.idaTop[0] ? brl(snap.idaTop[0].price) : '—'}, volta mín ${snap.voltaTop[0] ? brl(snap.voltaTop[0].price) : '—'}, melhor total ${snap.melhorTotal ? brl(snap.melhorTotal.total) : '—'}. Buscas no mês: ${budget.usadas}/${budget.limite}.`);

  const novos = escolherAlertas({ origem, ida, volta, combos, alvos: oc.alvos, state, realertar: config.realertar_se_cair ?? 100 });
  const msg = montarAlerta({ origem, novos, destinos: config.destinos });
  if (msg) {
    const todos = [...novos.ida, ...novos.volta, ...novos.total];
    const promo = todos.some((x) => x.promo);
    const b = novos.total[0];
    const top = b ? `ida+volta ${brl(b.total)}` : novos.ida[0] ? `ida ${brl(novos.ida[0].price)}` : `volta ${brl(novos.volta[0].price)}`;
    const primeiro = novos.ida[0] ? linkTrecho('ida', origem, novos.ida[0].date, novos.ida[0].city, config.destinos)
      : novos.volta[0] ? linkTrecho('volta', origem, novos.volta[0].date, novos.volta[0].city, config.destinos)
      : linkTrecho('ida', origem, b.ida, b.idaP.city, config.destinos);
    await send(msg, { title: `${promo ? '🔥 PROMOÇÃO' : 'Preço bom'} saindo de ${nome(origem)}: ${top}`, priority: promo ? 5 : 4, tags: promo ? 'rotating_light,airplane' : 'airplane', click: primeiro });
  }
  else log('Nada abaixo do alvo (ou já avisado).');

  // Resumo semanal: na primeira execução de Curitiba do dia escolhido.
  const diaSemana = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date(now.getTime() - 3 * 3_600_000).getUTCDay()];
  const hojeBR = new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
  if (origem === 'CWB' && diaSemana === config.resumo_semanal && state.ultimo_resumo !== hojeBR) {
    state.ultimo_resumo = hojeBR;
    await send(montarResumo(state, config, pool.totalLeft, now, limite), { title: 'Resumo semanal das passagens', priority: 3, tags: 'bar_chart' });
  }

  await aviso80();

  if (env.GITHUB_STEP_SUMMARY) {
    const linhas = [`## ${nome(origem)} (${trechos}) · ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`, '', '| | Dia | Preço |', '|---|---|---|',
      ...snap.idaTop.map((x) => `| Ida | ${fmtData(x.date)} | ${brl(x.price)}${x.city ? ` (${nome(x.city)})` : ''} |`),
      ...snap.voltaTop.map((x) => `| Volta | ${fmtData(x.date)} | ${brl(x.price)}${x.city ? ` (${nome(x.city)})` : ''} |`),
      '', snap.melhorTotal ? `**Melhor ida + volta:** ${brl(snap.melhorTotal.total)} (${fmtData(snap.melhorTotal.ida)} → ${fmtData(snap.melhorTotal.volta)}, ${snap.melhorTotal.noites} noites)` : '',
      '', `Buscas usadas no mês: ${budget.usadas}/${budget.limite} · saldo nas chaves: ${pool.keys.map((k) => `${k.nome}=${k.left ?? '?'}`).join(', ')}`];
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, linhas.join('\n') + '\n');
  }

  save();
  return { origem, snap, novos, msg };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((e) => { console.error(`Falhou: ${e.message}`); process.exit(1); });
}
