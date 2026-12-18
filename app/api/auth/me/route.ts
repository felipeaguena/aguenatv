import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { NO_STORE_HEADERS } from '@/lib/json-store';
import { turso, isTursoConfigured, ensureTursoSchema } from '@/lib/turso';
import { findLocalUserById } from '@/lib/users-local';
import { SessionUser, UserRole } from '@/lib/types';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Não autenticado' }, { status: 401, headers: NO_STORE_HEADERS });
  }

  let enrichedUser: SessionUser = { ...session, avatarUrl: null };

  // Busca dados atualizados (incluindo avatar_url) no Turso para manter o cookie JWT leve (< 4KB)
  let foundInTurso = false;
  if (isTursoConfigured()) {
    try {
      await ensureTursoSchema();
      const res = await turso.execute({
        sql: 'SELECT username, display_name, role, avatar_url FROM app_users WHERE id = ? LIMIT 1',
        args: [session.userId],
      });
      if (res.rows.length > 0) {
        const row: any = res.rows[0];
        foundInTurso = true;
        enrichedUser = {
          userId: session.userId,
          username: String(row.username || session.username),
          displayName: String(row.display_name || session.displayName),
          role: (row.role as UserRole) || session.role,
          avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
        };
      }
    } catch (err) {
      console.warn('[Auth/Me] Aviso ao consultar perfil no Turso:', err);
    }
  }

  if (!foundInTurso) {
    try {
      const localUser = await findLocalUserById(session.userId);
      if (localUser) {
        enrichedUser = {
          userId: session.userId,
          username: localUser.username || session.username,
          displayName: localUser.display_name || session.displayName,
          role: localUser.role || session.role,
          avatarUrl: localUser.avatar_url || null,
        };
      }
    } catch {}
  }

  return NextResponse.json({ user: enrichedUser }, { headers: NO_STORE_HEADERS });
}
