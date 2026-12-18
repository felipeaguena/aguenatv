import crypto from 'crypto';

const MAX_AVATAR_BYTES = 350 * 1024; // 350 KB (suficiente para 300x300 WebP/JPEG com folga)

const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
};

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicUrl: string;
}

export function getR2Config(): R2Config | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName = process.env.R2_BUCKET_NAME?.trim();
  const publicUrl = process.env.R2_PUBLIC_URL?.trim().replace(/\/+$/, '');

  if (!accountId || !accessKeyId || !secretAccessKey || !bucketName || !publicUrl) {
    return null;
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl,
  };
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function getSigningKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

async function signedR2Request(
  cfg: R2Config,
  method: 'PUT' | 'DELETE',
  objectKey: string,
  body: Buffer,
  contentType?: string,
  cacheControl?: string
): Promise<Response> {
  const region = 'auto';
  const service = 's3';
  const host = `${cfg.accountId}.r2.cloudflarestorage.com`;
  const encodedKey = objectKey
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const canonicalUri = `/${encodeURIComponent(cfg.bucketName)}/${encodedKey}`;
  const endpointUrl = `https://${host}${canonicalUri}`;

  const { amzDate, dateStamp } = formatAmzDate(new Date());
  const payloadHash = sha256Hex(body);

  const headersMap: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  if (contentType) {
    headersMap['content-type'] = contentType;
  }
  if (cacheControl) {
    headersMap['cache-control'] = cacheControl;
  }

  const sortedHeaderKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headersMap[k]}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(cfg.secretAccessKey, dateStamp, region, service);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders: Record<string, string> = {
    Authorization: authorization,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) fetchHeaders['Content-Type'] = contentType;
  if (cacheControl) fetchHeaders['Cache-Control'] = cacheControl;

  return fetch(endpointUrl, {
    method,
    headers: fetchHeaders,
    body: method === 'PUT' ? new Uint8Array(body) : undefined,
  });
}

function extractR2KeyFromUrl(url: string | null | undefined, cfg: R2Config): string | null {
  if (!url) return null;
  const prefix = `${cfg.publicUrl}/`;
  if (!url.startsWith(prefix)) return null;
  const key = url.slice(prefix.length).split('?')[0];
  return key.startsWith('avatars/') ? key : null;
}

export async function deleteAvatarFromR2(avatarUrl: string | null | undefined): Promise<void> {
  const cfg = getR2Config();
  if (!cfg) return;

  const key = extractR2KeyFromUrl(avatarUrl, cfg);
  if (!key) return;

  try {
    await signedR2Request(cfg, 'DELETE', key, Buffer.alloc(0));
  } catch (err) {
    console.warn('[AvatarStorage] Aviso ao remover avatar antigo do R2:', err);
  }
}

export function parseAvatarDataUrl(dataUrl: string): { mime: string; ext: string; buffer: Buffer } {
  const match = /^data:(image\/(?:webp|jpeg|jpg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error('Formato de imagem inválido. Utilize JPG, PNG ou WebP.');
  }

  const mime = match[1].toLowerCase();
  const ext = ALLOWED_MIME_EXT[mime];
  if (!ext) {
    throw new Error('Tipo de imagem não suportado.');
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) {
    throw new Error('Arquivo de imagem vazio.');
  }
  if (buffer.length > MAX_AVATAR_BYTES) {
    throw new Error('A imagem otimizada excedeu o limite máximo de 350 KB.');
  }

  return { mime, ext, buffer };
}

/**
 * Armazena o avatar já redimensionado (<= 300x300px):
 * - Se Cloudflare R2 estiver configurado nas variáveis de ambiente (R2_*), faz upload via S3 SigV4 e retorna a URL pública.
 * - Caso contrário, retorna o próprio Data URL otimizado (~10-25 KB) para persistência direta no Turso / local-users.json.
 */
export async function storeUserAvatar(
  userId: string,
  dataUrl: string,
  previousAvatarUrl?: string | null
): Promise<{ avatarUrl: string; storage: 'r2' | 'database' }> {
  const { mime, ext, buffer } = parseAvatarDataUrl(dataUrl);
  const cfg = getR2Config();

  if (cfg) {
    const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, '');
    const objectKey = `avatars/${safeUserId}-${Date.now()}.${ext}`;
    const res = await signedR2Request(
      cfg,
      'PUT',
      objectKey,
      buffer,
      mime,
      'public, max-age=31536000, immutable'
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Falha ao enviar avatar para o Cloudflare R2 (${res.status}): ${errText.slice(0, 150)}`);
    }

    if (previousAvatarUrl) {
      await deleteAvatarFromR2(previousAvatarUrl);
    }

    return {
      avatarUrl: `${cfg.publicUrl}/${objectKey}`,
      storage: 'r2',
    };
  }

  // Fallback imediato e sem custo extra: armazena o Data URL otimizado diretamente no Turso/SQLite
  return {
    avatarUrl: dataUrl.trim(),
    storage: 'database',
  };
}
