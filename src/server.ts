import express, { Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY || '';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

interface VehicleData {
  [key: string]: unknown;
}

interface EnrichedVariant extends VehicleData {
  _tecdoc?: Record<string, unknown>[];
}

interface ApiResponse {
  success: boolean;
  data?: EnrichedVariant[];
  error?: string;
}

const TECDOC_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded',
  'x-rapidapi-host': 'tecdoc-catalog.p.rapidapi.com',
  'x-rapidapi-key': RAPIDAPI_KEY
};

async function tecdocPost(endpoint: string, params: Record<string, string>): Promise<{ status: number; data: unknown }> {
  const body = new URLSearchParams(params);
  const res = await fetch(`https://tecdoc-catalog.p.rapidapi.com/${endpoint}`, {
    method: 'POST',
    headers: TECDOC_HEADERS,
    body: body.toString()
  });
  const text = await res.text();
  console.log(`TecDoc [${endpoint}] params=${JSON.stringify(params)} status=${res.status} body=${text.substring(0, 300)}`);
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    return { status: res.status, data: text };
  }
}

async function enrichWithTecDoc(variant: VehicleData): Promise<Record<string, unknown>> {
  const motorField   = (variant['MOTOR']          as string) || '';
  const ktypeId      = (variant['ID_KTYPE']        as string) || '';
  const modelTecdoc  = (variant['ID_MODELO_TECDOC'] as string) || '';
  const brandTecdoc  = (variant['ID_MARCA_TECDOC']  as string) || '';

  const enriched: Record<string, unknown> = {};

  // 1. Búsqueda por código de motor — limpiar formato "M57 D30 (306D3)" → "M57D30" y "306D3"
  const rawMotorCodes = motorField.split('|').map(c => c.trim()).filter(Boolean);
  const motorCodes: string[] = [];
  for (const raw of rawMotorCodes) {
    motorCodes.push(raw); // código completo
    const inner = raw.match(/\(([^)]+)\)/)?.[1]; // contenido entre paréntesis
    if (inner) motorCodes.push(inner);
    const clean = raw.replace(/\s*\([^)]*\)/, '').replace(/\s+/g, '').trim();
    if (clean && clean !== raw) motorCodes.push(clean);
  }
  const uniqueMotorCodes = [...new Set(motorCodes)];

  const motorResults: unknown[] = [];
  for (const code of uniqueMotorCodes) {
    const r = await tecdocPost('artlookup/search-articles-by-article-no', { articleNo: code, lang: 'es' });
    if (r.status === 200 && r.data && (Array.isArray(r.data) ? (r.data as unknown[]).length > 0 : true)) {
      motorResults.push({ code, result: r.data });
    }
  }
  if (motorResults.length) enriched['por_codigo_motor'] = motorResults;

  // 2. Búsqueda por ID_KTYPE
  if (ktypeId) {
    const r = await tecdocPost('artlookup/search-articles-by-article-no', {
      articleNo: ktypeId, lang: 'es', linkingTargetType: 'P', linkingTargetId: ktypeId
    });
    if (r.status === 200 && r.data && (Array.isArray(r.data) ? (r.data as unknown[]).length > 0 : true)) {
      enriched['por_ktype'] = r.data;
    }
  }

  // 3. Búsqueda por ID_MODELO_TECDOC
  if (modelTecdoc) {
    const r = await tecdocPost('artlookup/search-articles-by-article-no', {
      articleNo: modelTecdoc, lang: 'es', modelId: modelTecdoc, manuId: brandTecdoc
    });
    if (r.status === 200 && r.data && (Array.isArray(r.data) ? (r.data as unknown[]).length > 0 : true)) {
      enriched['por_modelo_tecdoc'] = r.data;
    }
  }

  return enriched;
}

// Endpoint de diagnóstico: ver respuesta RAW de TecDoc
app.get('/api/debug-tecdoc', async (req: Request, res: Response) => {
  const { articleNo, linkingTargetId, linkingTargetType, modelId, manuId, lang } = req.query as Record<string, string>;
  const params: Record<string, string> = { lang: lang || 'es' };
  if (articleNo) params['articleNo'] = articleNo;
  if (linkingTargetId) params['linkingTargetId'] = linkingTargetId;
  if (linkingTargetType) params['linkingTargetType'] = linkingTargetType;
  if (modelId) params['modelId'] = modelId;
  if (manuId) params['manuId'] = manuId;

  const r = await tecdocPost('artlookup/search-articles-by-article-no', params);
  res.json(r);
});

app.get('/api/matricula/:plate', async (req: Request, res: Response<ApiResponse>) => {
  const { plate } = req.params;

  if (!plate || plate.trim() === '') {
    res.status(400).json({ success: false, error: 'La matrícula es requerida' });
    return;
  }

  const cleanPlate = plate.replace(/[\s-]/g, '').toUpperCase();

  try {
    // 1. Llamada a la API de matrículas
    const matriculaRes = await fetch(
      `https://api-matriculas-espana.p.rapidapi.com/es?plate=${cleanPlate}`,
      {
        method: 'GET',
        headers: {
          'x-rapidapi-host': 'api-matriculas-espana.p.rapidapi.com',
          'x-rapidapi-key': RAPIDAPI_KEY
        }
      }
    );

    if (!matriculaRes.ok) {
      if (matriculaRes.status === 404) {
        res.status(404).json({ success: false, error: 'Matrícula no encontrada' });
        return;
      }
      if (matriculaRes.status === 403) {
        res.status(403).json({ success: false, error: 'Error de autenticación. Verifica tu API Key.' });
        return;
      }
      throw new Error(`Error de API matrículas: ${matriculaRes.status}`);
    }

    const parsed = await matriculaRes.json();
    const variants: EnrichedVariant[] = (Array.isArray(parsed) ? parsed : [parsed]);

    // 2. Para cada variante, enriquecer con TecDoc
    // Evitar llamadas duplicadas: agrupar variantes por ID_KTYPE único
    const seenKtypes = new Set<string>();
    const enrichedVariants = await Promise.all(
      variants.map(async (variant) => {
        const ktype = (variant['ID_KTYPE'] as string) || '';
        // Si ya procesamos este ktype, reutilizar solo los datos base
        if (ktype && seenKtypes.has(ktype)) {
          return { ...variant, _tecdoc: null };
        }
        if (ktype) seenKtypes.add(ktype);

        const tecdocData = await enrichWithTecDoc(variant);
        return { ...variant, _tecdoc: Object.keys(tecdocData).length ? tecdocData : null };
      })
    );

    res.json({ success: true, data: enrichedVariants });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ success: false, error: 'Error al consultar. Inténtalo de nuevo.' });
  }
});

app.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});
