const DEFAULT_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const RETRYABLE_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 12000;

const WINE_KEYS = ['country', 'tastingNotes', 'pairingSuggestion', 'wineryHistory'];
const PROFILE_KEYS = ['story', 'corkageFee'];

function getModelList() {
  const customModel = typeof process.env.GEMINI_MODEL === 'string' ? process.env.GEMINI_MODEL.trim() : '';
  return customModel ? [...new Set([customModel, ...DEFAULT_MODELS])] : DEFAULT_MODELS;
}

function parseRequestBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    return JSON.parse(body);
  }
  return body;
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return '';
  return parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim();
}

function safeJsonParse(rawText) {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

async function callGeminiWithFallback(apiKey, payload) {
  const models = getModelList();
  let lastError = 'Serviço de IA temporariamente indisponível. Tente novamente em instantes.';

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const data = await response.json().catch(() => null);

      if (response.ok) {
        return { ok: true, data, model };
      }

      lastError = data?.error?.message || `Erro na API Gemini (${model}, HTTP ${response.status}).`;

      if (!RETRYABLE_STATUSES.has(response.status)) {
        return { ok: false, error: lastError };
      }
    } catch (err) {
      lastError =
        err?.name === 'AbortError'
          ? `Tempo esgotado ao consultar o modelo ${model}.`
          : err?.message || `Falha de conexão com o modelo ${model}.`;
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: lastError };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido. Use POST.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY não configurada na Vercel.' });
  }

  let body;
  try {
    body = parseRequestBody(req.body);
  } catch (err) {
    return res.status(400).json({ error: 'Corpo da requisição JSON inválido.' });
  }

  const hasWineInput = WINE_KEYS.some((k) => k in body);
  const hasProfileInput = PROFILE_KEYS.some((k) => k in body);

  // Mantém 100% de retrocompatibilidade para chamadas de vinho e inclui story/corkageFee quando enviados
  const activeKeys = [];
  if (hasWineInput || !hasProfileInput) {
    activeKeys.push(...WINE_KEYS);
  }
  if (hasProfileInput) {
    PROFILE_KEYS.forEach((k) => {
      if (k in body) activeKeys.push(k);
    });
  }

  const inputFields = {};
  activeKeys.forEach((k) => {
    inputFields[k] = normalizeText(body[k]);
  });

  const hasAnyContent = activeKeys.some((k) => Boolean(inputFields[k]));
  if (!hasAnyContent) {
    const emptyBlock = {};
    activeKeys.forEach((k) => {
      emptyBlock[k] = '';
    });
    return res.status(200).json({
      en: { ...emptyBlock },
      es: { ...emptyBlock },
    });
  }

  const schemaBlock = {};
  activeKeys.forEach((k) => {
    schemaBlock[k] = '...';
  });

  const prompt = `Você é um tradutor especializado em enologia, hospitalidade e gastronomia para cartas de vinhos e perfis de restaurantes/lojas de alto padrão.

Traduza os campos abaixo do Português (pt-BR) para Inglês ("en") e Espanhol ("es"), retornando EXATAMENTE este formato JSON:
${JSON.stringify({ en: schemaBlock, es: schemaBlock }, null, 2)}

Regras enológicas e editoriais obrigatórias:
- Traduza de forma natural, elegante e fluente apenas textos descritivos, políticas de serviço (como rolha/corkage) e nomes de países.
- Preserve termos enológicos consagrados, nomes de uvas/castas, denominações de origem, terroirs e nomes próprios de vinícolas, restaurantes ou cidades (ex: Reserva, Gran Reserva, Brut, Terroir, DOCG, Mendoza, Douro).
- Preserve valores monetários (ex: R$ 80,00) sem converter moeda.
- NÃO invente, complete ou adicione informações que não existam nos campos enviados.
- Se um campo de entrada estiver vazio (""), retorne obrigatoriamente string vazia ("") para esse campo em "en" e "es".

Campos de entrada (JSON):
${JSON.stringify(inputFields, null, 2)}`;

  try {
    const payload = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        thinkingConfig: {
          thinkingLevel: 'LOW',
        },
      },
    };

    const geminiResult = await callGeminiWithFallback(apiKey, payload);
    if (!geminiResult.ok) {
      return res.status(500).json({ error: geminiResult.error });
    }

    const rawText = extractGeminiText(geminiResult.data);
    if (!rawText) {
      return res.status(500).json({ error: 'A IA não retornou tradução para os dados enviados.' });
    }

    let parsed;
    try {
      parsed = safeJsonParse(rawText);
    } catch (parseErr) {
      return res.status(500).json({
        error: 'Não foi possível interpretar o retorno JSON de tradução da IA.',
      });
    }

    const buildLang = (langBlock) => {
      const out = {};
      activeKeys.forEach((k) => {
        out[k] = inputFields[k] ? normalizeText(langBlock?.[k]) : '';
      });
      return out;
    };

    return res.status(200).json({
      en: buildLang(parsed?.en),
      es: buildLang(parsed?.es),
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Erro interno ao traduzir os dados.',
    });
  }
};
