import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Client = Prisma.TransactionClient;
type Permission = 'allowFriendRequests' | 'allowFollowers';

export function checkTarget(actor: string, target: string) {
  if (actor === target || !/^[a-zA-Z0-9_-]{1,128}$/.test(target)) {
    throw new BadRequestException('Cuenta inválida.');
  }
}

export function pair(a: string, b: string) {
  return a < b ? { userAAuthUserId: a, userBAuthUserId: b } : { userAAuthUserId: b, userBAuthUserId: a };
}

export function requestsBetween(a: string, b: string) {
  return {
    OR: [
      { fromAuthUserId: a, toAuthUserId: b },
      { fromAuthUserId: b, toAuthUserId: a },
    ],
  };
}

export async function lockPair(db: Client, a: string, b: string) {
  const key = JSON.stringify(pair(a, b));
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function assertOpen(db: Client, actor: string, target: string) {
  const block = await db.meuredBlock.findFirst({
    where: {
      OR: [
        { blockerAuthUserId: actor, blockedAuthUserId: target },
        { blockerAuthUserId: target, blockedAuthUserId: actor },
      ],
    },
  });
  if (block) throw new ForbiddenException('Esta conexión no está disponible.');
}

export async function blockedIds(db: Client, actor: string) {
  const rows = await db.meuredBlock.findMany({
    where: { OR: [{ blockerAuthUserId: actor }, { blockedAuthUserId: actor }] },
  });
  return rows.map((row) => (row.blockerAuthUserId === actor ? row.blockedAuthUserId : row.blockerAuthUserId));
}

export async function directory(path: string, body?: unknown) {
  const base = (process.env.MEURED_SERVICE_URL || process.env.MEURED_BASE_URL || 'http://meured-service:3032').replace(
    /\/+$/,
    '',
  );
  const key = process.env.MEURED_DIRECTORY_API_KEY || process.env.INTERNAL_API_KEY;
  if (key) {
    try {
      const response = await fetch(base + '/meuredms/internal/' + path, {
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        headers: { 'x-internal-api-key': key, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (response.ok) return await response.json();
    } catch {
      throw new ServiceUnavailableException('No se pudo consultar el directorio.');
    }
  }
  throw new ServiceUnavailableException('Directorio no disponible.');
}

export async function assertPermission(actor: string, target: string, permission: Permission) {
  checkTarget(actor, target);
  const settings = await directory('profiles/' + encodeURIComponent(target) + '/permissions');
  if (settings?.[permission] !== true) throw new ForbiddenException('Esta conexión no está disponible.');
}
