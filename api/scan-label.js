const DEFAULT_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const RETRYABLE_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 12000;

const ALLOWED_CATEGORIES = new Set(['red', 'white', 'rose', 'sparkling', 'dessert']);

const SCAN_PROMPT = `Você é um Sommelier Sênior especialista em vinhos internacionais, com domínio profundo de enologia, terroirs, vinícolas e harmonização gastronômica.

Analise cuidadosamente a foto deste rótulo de vinho (pode ser o rótulo frontal ou o contra-rótulo) com precisão enológica e retorne EXATAMENTE o objeto JSON abaixo, sem nenhum texto adicional fora do JSON.

Se a imagem NÃO for um rótulo de vinho ou estiver completamente ilegível/borrada a ponto de impedir a identificação mínima do produto, retorne apenas:
{ "error": "Motivo claro em português explicando por que não foi possível ler o rótulo." }

Caso consiga identificar o rótulo, retorne EXATAMENTE este schema JSON:
{
  "name": "Nome oficial do rótulo (sem traduzir)",
  "category": "red | white | rose | sparkling | dessert",
  "producer": "Nome da vinícola/produtor",
  "country": "País em Português (ex: Chile, França, Itália, Portugal, Argentina, Brasil)",
  "vintage": "Safra (ex: 2021 ou N/V se não visível)",
  "volume": "Volume (ex: 750ml)",
  "grapes": "Uvas/castas (ex: Cabernet Sauvignon, Malbec)",
  "tastingNotes": "Notas de degustação ricas e elegantes em Português (pt-BR)",
  "pairingSuggestion": "Sugestão de harmonização gastronômica em Português (pt-BR)",
  "terroir": "Região vinícola principal (ex: Mendoza, Douro, Borgonha, Valle del Maipo)",
  "wineryHistory": "Breve história real e envolvente da vinícola em Português (pt-BR)",
  "mapQuery": "Produtor, Região, País (para busca no Google Maps)",
  "i18n": {
    "en": {
      "country": "Country name in English",
      "tastingNotes": "Tasting notes translated naturally to English",
      "pairingSuggestion": "Food pairing translated naturally to English",
      "wineryHistory": "Winery history translated naturally to English"
    },
    "es": {
      "country": "Nombre del país en Español",
      "tastingNotes": "Notas de cata traducidas naturalmente al Español",
      "pairingSuggestion": "Maridaje sugerido traducido naturalmente al Español",
      "wineryHistory": "Historia de la bodega traducida naturalmente al Español"
    }
  }
}

Regras importantes:
- "category" DEVE ser exatamente um destes valores: "red", "white", "rose", "sparkling" ou "dessert".
- "name" deve manter o nome oficial do rótulo sem traduzir.
- Se a safra não estiver visível ou for um vinho não safrado, use "N/V".
- Se o volume não estiver visível, use "750ml".
- Traduza "country", "tastingNotes", "pairingSuggestion" e "wineryHistory" de forma natural e fluente para inglês ("en") e espanhol ("es"), preservando termos enológicos consagrados e nomes próprios.`;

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

function normalizeText(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function normalizeLocaleBlock(block) {
  return {
    country: normalizeText(block?.country),
    tastingNotes: normalizeText(block?.tastingNotes),
    pairingSuggestion: normalizeText(block?.pairingSuggestion),
    wineryHistory: normalizeText(block?.wineryHistory),
  };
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

  const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const imageBase64 = rawBase64.includes(',') ? rawBase64.split(',').pop().trim() : rawBase64;
  const mimeType =
    typeof body.mimeType === 'string' && body.mimeType.trim()
      ? body.mimeType.trim()
      : 'image/jpeg';

  if (!imageBase64) {
    return res.status(400).json({ error: 'Imagem do rótulo não enviada (imageBase64 ausente).' });
  }

  try {
    const payload = {
      contents: [
        {
          parts: [
            { text: SCAN_PROMPT },
            {
              inline_data: {
                mime_type: mimeType,
                data: imageBase64,
              },
            },
          ],
        },
      ],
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
      return res.status(500).json({
        error: 'A IA não retornou dados para esta imagem. Tente uma foto mais nítida do rótulo.',
      });
    }

    let parsed;
    try {
      parsed = safeJsonParse(rawText);
    } catch (parseErr) {
      return res.status(500).json({
        error: 'Não foi possível interpretar o retorno JSON da IA.',
      });
    }

    if (parsed?.error) {
      return res.status(500).json({ error: normalizeText(parsed.error, 'Imagem do rótulo ilegível.') });
    }

    const name = normalizeText(parsed?.name);
    if (!name) {
      return res.status(500).json({
        error: 'Não foi possível identificar o rótulo na imagem enviada. Tente aproximar a câmera.',
      });
    }

    const rawCategory = normalizeText(parsed?.category, 'red').toLowerCase();
    const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : 'red';
    const producer = normalizeText(parsed?.producer);
    const country = normalizeText(parsed?.country);
    const terroir = normalizeText(parsed?.terroir);
    const defaultMapQuery = [producer || terroir, terroir && producer ? terroir : '', country]
      .filter(Boolean)
      .join(', ');

    const result = {
      name,
      category,
      producer,
      country,
      vintage: normalizeText(parsed?.vintage, 'N/V') || 'N/V',
      volume: normalizeText(parsed?.volume, '750ml') || '750ml',
      grapes: normalizeText(parsed?.grapes),
      tastingNotes: normalizeText(parsed?.tastingNotes),
      pairingSuggestion: normalizeText(parsed?.pairingSuggestion),
      terroir,
      wineryHistory: normalizeText(parsed?.wineryHistory),
      mapQuery: normalizeText(parsed?.mapQuery) || defaultMapQuery,
      i18n: {
        en: normalizeLocaleBlock(parsed?.i18n?.en),
        es: normalizeLocaleBlock(parsed?.i18n?.es),
      },
    };

    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Erro interno ao processar a leitura do rótulo.',
    });
  }
};
