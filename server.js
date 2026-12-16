const express = require('express');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
const puppeteerExtra = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteerExtra.use(StealthPlugin());
const puppeteer = puppeteerExtra;

const app = express();
app.use(express.json());

// Diagnóstico temporário — hospedagem compartilhada (cPanel) não deixa
// instalar o Chromium do Puppeteer normalmente; esta rota investiga o que
// de fato existe no servidor antes de decidir o caminho certo.
app.get('/debug', (req, res) => {
  const candidatos = [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/usr/lib/chromium/chrome', '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
  ];
  const binariosEncontrados = candidatos.filter((p) => { try { return fs.existsSync(p); } catch { return false; } });

  const cacheDir = process.env.PUPPETEER_CACHE_DIR || `${os.homedir()}/.cache/puppeteer`;
  let cacheConteudo = null;
  try {
    cacheConteudo = fs.readdirSync(cacheDir, { recursive: true });
  } catch (e) {
    cacheConteudo = `erro ao ler: ${e.message}`;
  }

  let whichChrome = null;
  try { whichChrome = execSync('which google-chrome google-chrome-stable chromium chromium-browser 2>&1 || true').toString(); } catch (e) { whichChrome = e.message; }

  res.json({
    plataforma: process.platform, arquitetura: process.arch,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    homedir: os.homedir(), cacheDir, cacheConteudo, binariosEncontrados, whichChrome,
  });
});

// Diagnóstico temporário — isola se um "Navigation timeout" na Telecontrol é
// bloqueio/lentidão de REDE (ex: IP do Render bloqueado/limitado pelo
// WAF/Cloudflare da Telecontrol) ou algo específico do Puppeteer/Chrome,
// fazendo uma requisição HTTP crua (sem navegador) pro mesmo domínio.
app.get('/debug-rede', async (req, res) => {
  const inicio = Date.now();
  try {
    const resp = await fetch('https://posvenda.telecontrol.com.br/assist/externos/login_posvenda_new.php', {
      signal: AbortSignal.timeout(20000),
    });
    const corpo = await resp.text();
    res.json({
      ok: true, status: resp.status, ms: Date.now() - inicio,
      tamanhoCorpo: corpo.length, trecho: corpo.slice(0, 300),
    });
  } catch (e) {
    res.json({ ok: false, erro: e.message, ms: Date.now() - inicio });
  }
});

const TELECONTROL_USER = process.env.TELECONTROL_USER;
const TELECONTROL_PASS = process.env.TELECONTROL_PASS;
const TELECONTROL_LOGIN_URL = 'https://posvenda.telecontrol.com.br/assist/externos/login_posvenda_new.php';

// Plano Free do Render tem só 512MB de RAM pra Node + Chrome inteiros — sem
// isso o Chrome sozinho já passa desse limite e a instância é derrubada por
// OOM (visto em teste real: "Ran out of memory (used over 512MB)").
// NOTA: --single-process/--no-zygote foram testados e REMOVIDOS — reduzem
// RAM mas travam de verdade (hang, não só lentidão) em páginas com JS mais
// pesado, como a da Telecontrol (confirmado: timeout sempre em 30/60/120s
// mesmo numa página que uma requisição HTTP crua carrega em <1s). A economia
// de memória agora vem só de bloquear imagens/mídia/fonte (maior consumidor
// por página) e fechar o browser inteiro após cada requisição.
const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-breakpad',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--no-first-run',
  '--mute-audio',
  '--js-flags=--max-old-space-size=200',
];

let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: 'new',
      args: CHROME_ARGS,
    });
  }
  return browserPromise;
}

// Fecha o browser inteiro ao final de cada requisição de topo (em vez de
// manter 1 instância viva pra sempre) — cada busca já é esporádica (disparada
// manualmente ao gerar orçamento), então o custo de relançar o Chrome
// (~1-2s) é pequeno comparado ao risco de acumular memória entre chamadas
// até estourar os 512MB do plano Free.
async function encerrarBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  telecontrolLoggedIn = false;
  if (browser) await browser.close().catch(() => {});
}

// Bloqueia imagens/fontes/mídia — é o maior consumidor de RAM por página,
// principalmente nos marketplaces (Mercado Livre/Shopee/Google Shopping têm
// grades inteiras de fotos de produto) e não é necessário pra extrair
// texto/preço via seletor CSS.
async function bloquearRecursosPesados(page) {
  // --single-process deixa a navegação mais lenta (um único processo faz
  // tudo: rede, render, JS) — o timeout padrão de 30s do Puppeteer passou a
  // estourar em testes reais; 60s dá folga sem mascarar uma falha de verdade.
  page.setDefaultNavigationTimeout(45000);
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const tipo = req.resourceType();
    if (tipo === 'image' || tipo === 'media' || tipo === 'font') req.abort();
    else req.continue();
  });
}

// BUG CORRIGIDO: antes havia UMA página Puppeteer (`telecontrolPage`) reusada
// por TODAS as buscas na Telecontrol. Quando duas requisições de
// "Gerar Orçamento" se sobrepunham no tempo (ex: usuário clica, espera, e
// clica de novo logo em seguida; ou uma OS com várias peças elegíveis dispara
// várias buscas em paralelo), a segunda chamada a `page.goto()` CANCELAVA a
// navegação da primeira (erro `net::ERR_ABORTED`) — e esse erro de rede era
// silenciosamente tratado como "peça não encontrada", caindo pro Mercado
// Livre/Shopee mesmo a peça existindo certinho na Telecontrol. Reproduzido e
// confirmado em teste manual (2-3 chamadas concorrentes: só a ÚLTIMA a
// começar "ganhava" a página, as outras voltavam ERR_ABORTED).
//
// Correção: login é feito 1x só (protegido por mutex pra não logar em
// paralelo) numa página temporária que é fechada em seguida; as COOKIES de
// sessão ficam no browser context (compartilhado entre todas as páginas), não
// na página em si. Cada busca então abre a SUA PRÓPRIA página nova (como já
// era feito em `buscarMarketplaceGenerico`) — não concorre com nenhuma outra
// busca em andamento, e ainda assim reaproveita a sessão já autenticada.
let telecontrolLoggedIn = false;
let loginEmAndamento = null; // mutex: evita 2 logins simultâneos

async function fazerLoginTelecontrol() {
  const browser = await getBrowser();
  const page = await browser.newPage();
  await bloquearRecursosPesados(page);
  try {
    await page.goto(TELECONTROL_LOGIN_URL, { waitUntil: 'domcontentloaded' });
    await page.type('input[type="text"]', TELECONTROL_USER, { delay: 10 });
    await page.type('input[type="password"]', TELECONTROL_PASS, { delay: 10 });
    await Promise.all([
      page.click('button[type="submit"]'),
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    ]);

    const url = page.url();
    if (url.includes('login_posvenda')) {
      telecontrolLoggedIn = false;
      throw new Error('Falha no login da Telecontrol (verifique TELECONTROL_USER/TELECONTROL_PASS)');
    }
    telecontrolLoggedIn = true;
  } finally {
    await page.close();
  }
}

// Garante que exista uma sessão logada (cookies no browser context). Se já
// houver um login em andamento (outra requisição concorrente chegou
// primeiro), espera o MESMO login terminar em vez de disparar outro em
// paralelo.
async function garantirLoginTelecontrol() {
  if (telecontrolLoggedIn) return;
  if (!loginEmAndamento) {
    loginEmAndamento = fazerLoginTelecontrol().finally(() => {
      loginEmAndamento = null;
    });
  }
  await loginEmAndamento;
}

/**
 * Busca peça na Telecontrol para uma marca específica.
 * O portal Telecontrol é um "Login Único": cada fabricante tem um ID
 * numérico (visto nos cards de `login_unico.php?id=XX`), clicar nesse link
 * faz um handshake SSO que abre `{subdominio}.telecontrol.com.br/login.php`
 * e autentica automaticamente nesse subdomínio — navegar direto para o
 * subdomínio sem passar por esse link NÃO funciona (cai de volta no login).
 * A busca por referência exata do fabricante (produtos.codigofabricante) é
 * o caminho mais confiável; busca por texto livre (descrição) só funciona
 * quando bate com o cadastro exato do fabricante, então pode não encontrar
 * nada — isso é esperado e tratado como "não encontrada" (cai para Mercado
 * Livre / Shopee).
 */
async function buscarTelecontrol({ marcaId, referenciaPeca, descricaoPeca }, tentandoRelogin = true) {
  await garantirLoginTelecontrol();
  const browser = await getBrowser();
  const page = await browser.newPage(); // página isolada por busca — ver comentário acima de garantirLoginTelecontrol
  await bloquearRecursosPesados(page);
  try {
    return await buscarTelecontrolNaPagina(page, { marcaId, referenciaPeca, descricaoPeca }, tentandoRelogin);
  } finally {
    await page.close();
  }
}

async function buscarTelecontrolNaPagina(page, { marcaId, referenciaPeca, descricaoPeca }, tentandoRelogin) {
  // 'domcontentloaded' em vez de 'networkidle2': o portal da Telecontrol
  // mantém alguma conexão de fundo (polling/analytics) que nunca "zera" por
  // 500ms seguidos — com networkidle2 a navegação sempre bate o timeout
  // configurado (testado com 30s/60s/120s, sempre estourou igual), mesmo com
  // a página já totalmente carregada e usável.
  await page.goto(`https://posvenda.telecontrol.com.br/assist/login_unico.php?id=${marcaId}`, {
    waitUntil: 'domcontentloaded',
  });

  // Sessão pode ter expirado entre o login e esta busca (ex: muito tempo sem
  // uso) — se o SSO devolveu pra tela de login em vez do subdomínio da marca,
  // refaz o login 1x (não concorrente: passa por garantirLoginTelecontrol) e
  // tenta de novo, em vez de já desistir e cair pro marketplace.
  if (page.url().includes('login_posvenda')) {
    telecontrolLoggedIn = false;
    if (tentandoRelogin) {
      await garantirLoginTelecontrol();
      return buscarTelecontrolNaPagina(page, { marcaId, referenciaPeca, descricaoPeca }, false);
    }
    return { encontrada: false, erro: 'sessão Telecontrol expirada (login novamente falhou)' };
  }

  // Algumas marcas ficam em subdomínio próprio na raiz
  // (ex: esmaltec.telecontrol.com.br/tabela_precos.php), outras no mesmo
  // domínio sob /assist/ (ex: Gama Italy, IBBL, Itatiaia, Grupo Multilaser:
  // posvenda.telecontrol.com.br/assist/tabela_precos.php) — depois do SSO
  // acima já estamos na origem/diretório certos, então deriva o path a
  // partir da página atual (menu_inicial.php) em vez de supor um fixo.
  const atual = new URL(page.url());
  const diretorio = atual.pathname.replace(/[^/]*$/, '');
  const base = `${atual.origin}${diretorio}tabela_precos.php`;
  await page.goto(base, { waitUntil: 'domcontentloaded' });

  // O formulário real exige um valor pré-selecionado via popup de autocomplete
  // ("a lupa") para o botão "Listar Peças" funcionar via clique/JS. O caminho
  // confiável é replicar a navegação GET que o form realmente dispara,
  // reaproveitando `tabela` e `token_form` (CSRF) já presentes na página.
  const formInfo = await page.evaluate(() => {
    const f = document.forms['frm_tabela'] || document.querySelector('form');
    if (!f) return null;
    return {
      tabela: f.tabela ? f.tabela.value : '',
      token_form: f.token_form ? f.token_form.value : '',
    };
  });

  if (!formInfo) {
    return { encontrada: false, erro: 'SSO não autenticou nesse subdomínio (verifique marcaId/subdominio)' };
  }

  const params = new URLSearchParams({
    tabela: formInfo.tabela,
    referencia_produto: '',
    descricao_produto: '',
    voltagem_produto: '',
    referencia_peca: referenciaPeca || '',
    exibir_inativas: '',
    descricao_peca: descricaoPeca || '',
    btn_acao: '',
    token_form: formInfo.token_form,
  });

  await page.goto(`${base}?${params.toString()}`, { waitUntil: 'domcontentloaded' });

  const bodyText = await page.evaluate(() => document.body.innerText);
  if (/n[aã]o encontrad/i.test(bodyText)) {
    return { encontrada: false };
  }

  // IMPORTANTE: portais diferentes (ex: Gama Italy) NÃO mostram "Peça Nao
  // Encontrada" quando a referência não bate — em vez disso listam peças de
  // um catálogo padrão/demo. Por isso exigimos que a linha encontrada tenha
  // a Referência EXATAMENTE igual ao que buscamos (sem isso, um "primeiro
  // preço que aparecer na página" pode devolver o valor de uma peça
  // completamente diferente). Sem referenciaPeca informada, não arriscamos
  // nenhum match — trata como não encontrada.
  if (!referenciaPeca) {
    return { encontrada: false, erro: 'referenciaPeca não informada — busca por descrição livre não é confiável nesse portal' };
  }

  const resultado = await page.evaluate((referenciaAlvo) => {
    const alvoNormalizado = referenciaAlvo.trim().toLowerCase();
    const rows = [...document.querySelectorAll('table tr')];
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td')].map((td) => td.innerText.trim());
      if (cells.length < 2) continue;
      if (cells[0].toLowerCase() !== alvoNormalizado) continue;
      const precoCell = cells.find((c) => /^\s*R?\$?\s*\d+[.,]\d{2}\s*$/.test(c));
      if (precoCell) {
        const preco = parseFloat(precoCell.replace(/[R$\s]/g, '').replace(',', '.'));
        return { preco, descricao: cells[1] || cells[0] };
      }
    }
    return null;
  }, referenciaPeca);

  if (!resultado || Number.isNaN(resultado.preco)) {
    return { encontrada: false };
  }

  return {
    encontrada: true,
    preco: resultado.preco,
    nome: resultado.descricao,
    autorizada: true,
    fonte: 'telecontrol',
  };
}

async function buscarMarketplaceGenerico({ url, seletorItem, seletorTitulo, seletorPreco, seletorLink, origem }) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  await bloquearRecursosPesados(page);
  try {
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setViewport({ width: 1366, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    const resultado = await page.evaluate(
      (seletorItem, seletorTitulo, seletorPreco, seletorLink) => {
        const item = document.querySelector(seletorItem);
        if (!item) return null;
        const tituloEl = item.querySelector(seletorTitulo);
        const precoEl = item.querySelector(seletorPreco);
        const linkEl = item.querySelector(seletorLink) || item;
        if (!tituloEl || !precoEl) return null;
        return {
          titulo: tituloEl.innerText.trim(),
          precoTexto: precoEl.innerText.trim(),
          link: linkEl.href || null,
        };
      },
      seletorItem,
      seletorTitulo,
      seletorPreco,
      seletorLink
    );
    if (!resultado) return { encontrada: false };
    const preco = parseFloat(resultado.precoTexto.replace(/[^\d,]/g, '').replace(',', '.'));
    if (Number.isNaN(preco)) return { encontrada: false };
    return {
      encontrada: true,
      preco,
      nome: resultado.titulo,
      link: resultado.link,
      autorizada: false,
      fonte: origem,
    };
  } catch (e) {
    return { encontrada: false, erro: e.message };
  } finally {
    await page.close();
  }
}

function buscarMercadoLivre(termo) {
  return buscarMarketplaceGenerico({
    url: `https://lista.mercadolivre.com.br/${encodeURIComponent(termo)}`,
    seletorItem: 'li.ui-search-layout__item, .ui-search-layout__item',
    seletorTitulo: '.poly-component__title, .ui-search-item__title',
    seletorPreco: '.andes-money-amount__fraction',
    seletorLink: 'a',
    origem: 'mercadolivre',
  });
}

function buscarShopee(termo) {
  return buscarMarketplaceGenerico({
    url: `https://shopee.com.br/search?keyword=${encodeURIComponent(termo)}`,
    seletorItem: '[data-sqe="item"]',
    seletorTitulo: '[data-sqe="name"]',
    seletorPreco: '.vioxXd, [class*="price"]',
    seletorLink: 'a',
    origem: 'shopee',
  });
}

// Google Shopping (aba "Shopping" da pesquisa normal do Google) como última
// alternativa quando Mercado Livre e Shopee não acham nada — a Shopee em
// particular costuma bloquear a busca direta (anti-bot forte), então o
// Google Shopping funciona como um agregador que já varre várias lojas de
// uma vez. Mantém o mesmo padrão genérico de scraping usado acima; os
// seletores do Google mudam com frequência, por isso há mais de uma opção
// por campo (fallback com vírgula = "ou").
function buscarGoogleShopping(termo) {
  return buscarMarketplaceGenerico({
    url: `https://www.google.com/search?tbm=shop&q=${encodeURIComponent(termo)}&hl=pt-BR&gl=br`,
    seletorItem: '.sh-dgr__grid-result, .pla-unit, .sh-dlr__list-result',
    seletorTitulo: '.tAxDx, .pla-unit-title, h3, h4',
    seletorPreco: '.a8Pemb, .T14wmb, [aria-hidden="true"]',
    seletorLink: 'a',
    origem: 'google-shopping',
  });
}

// DESATIVADO TEMPORARIAMENTE: a página da Telecontrol é pesada demais pro
// plano Free do Render (512MB) — com --single-process o Chrome trava de
// verdade nela (timeout sempre, mesmo em 120s), sem single-process ele
// completa mas estoura memória e derruba a instância inteira (o que também
// tiraria do ar Mercado Livre/Shopee/Google Shopping até o serviço voltar).
// Responde erro na hora, sem nunca abrir o Chrome pra essa rota — o chamador
// (api-node) já trata qualquer `encontrada:false` como "cai pro marketplace".
app.post('/telecontrol/buscar', async (req, res) => {
  res.status(503).json({
    encontrada: false,
    erro: 'Telecontrol temporariamente desativado neste serviço (limite de memória do plano Free do Render) — caindo para marketplace.',
  });
});

app.post('/mercadolivre/buscar', async (req, res) => {
  try {
    const resultado = await buscarMercadoLivre(req.body.termo);
    res.json(resultado);
  } catch (e) {
    res.status(500).json({ encontrada: false, erro: e.message });
  } finally {
    await encerrarBrowser();
  }
});

app.post('/shopee/buscar', async (req, res) => {
  try {
    const resultado = await buscarShopee(req.body.termo);
    res.json(resultado);
  } catch (e) {
    res.status(500).json({ encontrada: false, erro: e.message });
  } finally {
    await encerrarBrowser();
  }
});

app.post('/google-shopping/buscar', async (req, res) => {
  try {
    const resultado = await buscarGoogleShopping(req.body.termo);
    res.json(resultado);
  } catch (e) {
    res.status(500).json({ encontrada: false, erro: e.message });
  } finally {
    await encerrarBrowser();
  }
});

app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`orcamento-scraper ouvindo na porta ${PORT}`));
