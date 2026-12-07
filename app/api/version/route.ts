import { NextResponse } from 'next/server';

export interface AppVersionInfo {
  currentVersion: string;
  latestVersion: string;
  releaseDate: string;
  apkDownloadUrl: string;
  githubUrl: string;
  changelog: string[];
}

export async function GET() {
  let latestVersion = '0.3.2';
  let apkDownloadUrl = 'https://github.com/felipeaguena/aguenatv/releases';
  let changelog = [
    'Correção completa dos canais de TV ao vivo na Web, APK Mobile e APK TV/Tablet',
    'Proxy HLS nativo no APK e streaming same-origin na Web com proteção rigorosa de 1 conexão ativa',
    'Fixação de servidor edge por sessão, encerramento automático ao trocar de canal/aba e debounce de zapping',
    'Correção de marcação automática de assistidos (2 min finais, pular encerramento e próximo capítulo)',
    'Correção do toque duplo para tela cheia no APK Android e estabilidade do proxy IPTV no Next.js 16.4+',
  ];

  try {
    const ghRes = await fetch('https://api.github.com/repos/felipeaguena/aguenatv/releases/latest', {
      headers: {
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'AGUENATV-App',
      },
      next: { revalidate: 300 },
    });
    if (ghRes.ok) {
      const data = await ghRes.json();
      if (data.tag_name) {
        latestVersion = data.tag_name.replace(/^v/, '');
      }
      const apkAssets = (data.assets || []).filter(
        (a: { name?: string; browser_download_url?: string }) => a.name?.endsWith('.apk')
      );
      const apkAsset =
        apkAssets.find((a: { name?: string }) => a.name === 'AGUENATV-release.apk') ||
        apkAssets.find(
          (a: { name?: string }) => a.name?.includes('release') && a.name?.includes('mobile')
        ) ||
        apkAssets.find((a: { name?: string }) => a.name?.includes('release')) ||
        apkAssets[0];
      if (apkAsset?.browser_download_url) {
        apkDownloadUrl = apkAsset.browser_download_url;
      } else if (data.html_url) {
        apkDownloadUrl = data.html_url;
      }
      if (data.body) {
        const parsed = data.body
          .split('\n')
          .map((line: string) => line.trim())
          .filter((line: string) => line.startsWith('-') || line.startsWith('*'))
          .map((line: string) => line.replace(/^[-*]\s*/, ''));
        if (parsed.length > 0) changelog = parsed;
      }
    }
  } catch (err) {
    console.warn('Erro ao consultar releases do GitHub:', err);
  }

  const versionData: AppVersionInfo = {
    currentVersion: '0.3.2',
    latestVersion,
    releaseDate: '2026-12-06',
    apkDownloadUrl,
    githubUrl: 'https://github.com/felipeaguena/aguenatv',
    changelog,
  };

  return NextResponse.json(versionData, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
