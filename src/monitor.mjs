// Monitor de passagens CWB/GRU → Madrid/Barcelona.
// Uso:  node src/monitor.mjs --origem CWB   |  --origem GRU  |  --teste  |  --resumo
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { oneWayUrl, googleFlightsUrl } from './gflights.mjs';
import { notify } from './notify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOMES = { MAD: 'Madrid', BCN: 'Barcelona', CWB: 'Curitiba', GRU: 'São Paulo' };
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
 * Busca um período para uma lista de cidades. Tenta primeiro as duas cidades numa busca só ("MAD,BCN").
 * Se o calendário não aceitar, passa a buscar uma cidade por vez e guarda isso no estado.
 * Devolve { 'YYYY-MM-DD': { price, city } } com o menor preço de cada dia.
 */
export async function buscarPeriodo({ kind, origem, destinos, start, end, ctx }) {
  const { state, log } = ctx;
  const melhor = {};
  const junta = (precos, city) => {
    for (const [d, price] of Object.entries(precos)) if (!melhor[d] || price < melhor[d].price) melhor[d] = { price, city };
  };
  const rota = (cities) => (kind === 'ida' ? { from: origem, to: cities } : { from: cities, to: origem });

  if (state.combinado !== false && destinos.length > 1) {
    try {
      const precos = await calendario({ ...rota(destinos.join(',')), start, end, ...ctx.api });
      if (Object.keys(precos).length) {
        if (state.combinado !== true) log('✔ O calendário aceitou Madrid e Barcelona numa busca só.');
        state.combinado = true;
        junta(precos, null);
        return melhor;
      }
      throw new Error('busca combinada voltou sem preços');
    } catch (e) {
      if (/limite mensal|nenhuma chave/.test(e.message)) throw e;
      if (state.combinado === true) throw e; // já funcionou antes: é outro problema
      log(`ℹ Busca combinada não funcionou (${e.message}). Passando a buscar uma cidade por vez.`);
      state.combinado = false;
    }
  }
  for (const city of destinos) junta(await calendario({ ...rota(city), start, end, ...ctx.api }), city);
  return melhor;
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
  const dest = city || destinos;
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
  for (const k of Object.keys(state.alertados)) if (k.startsWith(`${origem}|`) && !k.includes('|rt|') && !vistos.has(k)) delete state.alertados[k];
  return novos;
}

/** Ida e volta direto (mesma reserva): escolhe o que avisar, sem repetir. */
export function alertasIdaVolta({ origem, rt, alvo, state, realertar }) {
  state.alertados ??= {};
  const novos = [];
  const vistos = new Set();
  const lista = Object.entries(rt).flatMap(([city, dias]) => Object.entries(dias).map(([date, v]) => ({ city, date, ...v }))).sort((a, b) => a.price - b.price);
  for (const x of lista) {
    const key = `${origem}|rt|${x.city}|${x.date}`;
    vistos.add(key);
    if (x.price > alvo.bom) { delete state.alertados[key]; continue; }
    const ultimo = state.alertados[key];
    if (ultimo == null || x.price <= ultimo - realertar) { novos.push({ ...x, promo: x.price <= alvo.promo }); state.alertados[key] = x.price; }
  }
  for (const k of Object.keys(state.alertados)) if (k.startsWith(`${origem}|rt|`) && !vistos.has(k)) delete state.alertados[k];
  return { novos, lista };
}

export const linkIdaVolta = (origem, city, ida, volta) => googleFlightsUrl([{ from: origem, to: city, date: ida }, { from: city, to: origem, date: volta }]);

export function montarAlertaIdaVolta({ origem, novos, noites, separados }) {
  if (!novos.length) return null;
  const promo = novos.some((x) => x.promo);
  const linhas = novos.slice(0, 4).map((x, i) => {
    const sep = separados?.(x);
    const comp = sep ? ` (comprando separado: ${brl(sep)})` : '';
    const l = `${x.promo ? '🔥 ' : '• '}${nome(origem)} ⇄ ${nome(x.city)}: ida ${fmtData(x.date)}, volta ${fmtData(x.volta)} · *${brl(x.price)}*${comp}`;
    return i === 0 ? `${l}\n  ${linkIdaVolta(origem, x.city, x.date, x.volta)}` : l;
  });
  const extra = novos.length > 4 ? `\n  (+${novos.length - 4} datas abaixo do alvo)` : '';
  return [`✈️ *${promo ? 'PROMOÇÃO' : 'Preço bom'}* · ida e volta direto (mesma reserva, ${noites} noites)`, linhas.join('\n') + extra, 'Confira no Google Flights antes de comprar: o preço muda rápido.'].join('\n\n');
}

function linhaTrecho(kind, origem, x, destinos, comLink) {
  const cidade = x.city ? ` (${nome(x.city)})` : '';
  const linha = `${x.promo ? '🔥 ' : '• '}${fmtData(x.date)}: *${brl(x.price)}*${cidade}`;
  return comLink ? `${linha}\n  ${linkTrecho(kind, origem, x.date, x.city, destinos)}` : linha;
}

export function montarAlerta({ origem, novos, destinos, comparacao }) {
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
  if (comparacao) partes.push(comparacao);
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
    b ? `Melhor ida + volta (separados): *${brl(b.total)}* (ida ${fmtData(b.ida)} + volta ${fmtData(b.volta)}, ${b.noites} noites)` : 'Melhor ida + volta (separados): —',
    snap.idaVoltaDireto?.length ? `Ida e volta direto mais barata: *${brl(snap.idaVoltaDireto[0].price)}* (${nome(snap.idaVoltaDireto[0].city)}, ida ${fmtData(snap.idaVoltaDireto[0].date)}, volta ${fmtData(snap.idaVoltaDireto[0].volta)})` : null,
  ].filter(Boolean).join('\n');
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

function comparar(origem, snap, state) {
  if (origem !== 'GRU' || !snap?.melhorTotal || !state.ultimo?.CWB?.melhorTotal) return null;
  const sp = snap.melhorTotal.total, cwb = state.ultimo.CWB.melhorTotal.total;
  const dif = cwb - sp;
  return dif > 0
    ? `💡 Saindo de Curitiba o melhor ida + volta está ${brl(cwb)}. Por São Paulo fica ${brl(dif)} mais barato, *sem contar* o voo Curitiba ⇄ São Paulo e a folga entre os voos.`
    : `💡 Saindo de Curitiba o melhor ida + volta está ${brl(cwb)}, igual ou mais barato que por São Paulo.`;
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
  const direto = trechos === 'idavolta';
  const buscaIda = trechos === 'ida' || trechos === 'ambos';
  const buscaVolta = trechos === 'volta' || trechos === 'ambos';
  const porTrecho = state.combinado === false ? config.destinos.length : 1;
  const precisa = direto ? config.destinos.length : (buscaIda ? porTrecho : 0) + (buscaVolta ? porTrecho : 0);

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

  const avisarErro = async (e) => {
    log(`✖ Erro nas buscas: ${e.message}`);
    const hoje = now.toISOString().slice(0, 10);
    if (state.ultimo_erro_avisado !== hoje) {
      state.ultimo_erro_avisado = hoje;
      await send(`⚠️ O monitor de passagens (${nome(origem)}) não conseguiu buscar preços: ${e.message}`, { title: 'Monitor de passagens com erro', priority: 3, tags: 'warning' });
    }
    save();
  };

  // ---- Ida e volta direto (mesma reserva), duração fixa ----
  if (direto) {
    const noites = config.ida_e_volta?.noites || 13;
    const alvo = oc.alvos.ida_e_volta || oc.alvos.total;
    const rt = {};
    const falhas = [];
    // uma busca por cidade, cobrindo todos os dias de ida do período; se uma falhar, segue com a outra
    for (const city of config.destinos) {
      try { rt[city] = await calendario({ from: origem, to: city, start: config.ida.de, end: config.ida.ate, noites, ...ctx.api }); }
      catch (e) {
        if (/limite mensal|nenhuma chave/.test(e.message)) { await avisarErro(e); throw e; }
        falhas.push(`${nome(city)}: ${e.message}`);
        log(`✖ Ida e volta ${nome(origem)} ⇄ ${nome(city)}: ${e.message}`);
      }
    }
    if (falhas.length === config.destinos.length) { const e = new Error(`ida e volta direto falhou: ${falhas.join(' | ')}`); await avisarErro(e); throw e; }
    if (falhas.length) await avisarErro(new Error(`ida e volta direto só funcionou em parte (${falhas.join(' | ')})`));
    for (const city of config.destinos) if (!rt[city] && guardado.rt?.[city]) rt[city] = guardado.rt[city]; // mantém o último resultado da cidade que falhou
    guardado.rt = rt; guardado.rt_quando = now.toISOString(); guardado.rt_noites = noites;
    const { novos, lista } = alertasIdaVolta({ origem, rt, alvo, state, realertar: config.realertar_se_cair ?? 100 });
    state.ultimo ??= {};
    (state.ultimo[origem] ??= { quando: now.toISOString(), idaTop: [], voltaTop: [], melhorTotal: null }).idaVoltaDireto = lista.slice(0, 5);
    state.ultimo[origem].idaVoltaDireto_quando = now.toISOString();
    // compara com comprar separado nas mesmas datas (preços guardados das buscas de só ida/só volta)
    const separados = (x) => {
      const a = guardado.ida?.[x.date], b = guardado.volta?.[x.volta];
      return a && b ? a.price + b.price : null;
    };
    const msg = montarAlertaIdaVolta({ origem, novos, noites, separados });
    log(`${nome(origem)} (ida e volta direto, ${noites} noites): ${lista.length} datas com preço. Mais barata: ${lista[0] ? `${brl(lista[0].price)} (${nome(lista[0].city)}, ${fmtData(lista[0].date)})` : '—'}. Buscas no mês: ${budget.usadas}/${budget.limite}.`);
    if (msg) {
      const promo = novos.some((x) => x.promo);
      await send(msg, { title: `${promo ? '🔥 PROMOÇÃO' : 'Preço bom'} ida e volta: ${nome(origem)} ⇄ ${nome(novos[0].city)} ${brl(novos[0].price)}`, priority: promo ? 5 : 4, tags: promo ? 'rotating_light,airplane' : 'airplane', click: linkIdaVolta(origem, novos[0].city, novos[0].date, novos[0].volta) });
    } else log('Nada abaixo do alvo (ou já avisado).');
    if (env.GITHUB_STEP_SUMMARY) {
      const linhas = [`## ${nome(origem)} · ida e volta direto (${noites} noites)`, '', `Ida entre ${fmtData(config.ida.de)} e ${fmtData(config.ida.ate)} · 5 mais baratas de cada cidade`, ''];
      for (const city of config.destinos) {
        const doCity = lista.filter((x) => x.city === city);
        linhas.push(`### ${nome(city)}`);
        if (!doCity.length) { linhas.push('', '_Sem resultados nesta busca._', ''); continue; }
        const precos = doCity.map((x) => x.price);
        linhas.push('', `${doCity.length} dias com preço · de ${brl(Math.min(...precos))} a ${brl(Math.max(...precos))}`, '', '| Ida | Volta | Preço |', '|---|---|---|',
          ...doCity.slice(0, 5).map((x) => `| ${fmtData(x.date)} | ${fmtData(x.volta)} | ${brl(x.price)} |`), '');
      }
      linhas.push(`Buscas usadas no mês: ${budget.usadas}/${budget.limite}`);
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, linhas.join('\n') + '\n');
    }
    await aviso80();
    save();
    return { origem, direto: true, lista, novos, msg };
  }
  try {
    if (buscaIda) { guardado.ida = await buscarPeriodo({ kind: 'ida', origem, destinos: config.destinos, start: config.ida.de, end: config.ida.ate, ctx }); guardado.ida_quando = now.toISOString(); }
    if (buscaVolta) { guardado.volta = await buscarPeriodo({ kind: 'volta', origem, destinos: config.destinos, start: voltaDe, end: voltaAte, ctx }); guardado.volta_quando = now.toISOString(); }
  } catch (e) {
    await avisarErro(e);
    throw e;
  }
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
  if (state.ultimo[origem]?.idaVoltaDireto) { snap.idaVoltaDireto = state.ultimo[origem].idaVoltaDireto; snap.idaVoltaDireto_quando = state.ultimo[origem].idaVoltaDireto_quando; }
  state.ultimo[origem] = snap;
  state.historico ??= {};
  (state.historico[origem] ??= []).push({ quando: snap.quando, ida: snap.idaTop[0]?.price ?? null, volta: snap.voltaTop[0]?.price ?? null, total: snap.melhorTotal?.total ?? null });
  state.historico[origem] = state.historico[origem].slice(-200);
  log(`${nome(origem)} (${trechos}): ${snap.dias_com_preco.ida} dias de ida e ${snap.dias_com_preco.volta} de volta com preço. Ida mín ${snap.idaTop[0] ? brl(snap.idaTop[0].price) : '—'}, volta mín ${snap.voltaTop[0] ? brl(snap.voltaTop[0].price) : '—'}, melhor total ${snap.melhorTotal ? brl(snap.melhorTotal.total) : '—'}. Buscas no mês: ${budget.usadas}/${budget.limite}.`);

  const novos = escolherAlertas({ origem, ida, volta, combos, alvos: oc.alvos, state, realertar: config.realertar_se_cair ?? 100 });
  const msg = montarAlerta({ origem, novos, destinos: config.destinos, comparacao: comparar(origem, snap, state) });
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
