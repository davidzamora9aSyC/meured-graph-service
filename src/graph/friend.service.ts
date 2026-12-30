import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { MeuredFriendRequestStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RabbitPublisher } from '../rabbitmq/rabbitmq.publisher';
import {
  assertOpen,
  assertPermission,
  blockedIds,
  checkTarget,
  directory,
  lockPair,
  pair,
  requestsBetween,
} from './access';

@Injectable()
export class FriendService {
  constructor(
    private readonly db: PrismaService,
    private readonly publisher: RabbitPublisher,
  ) {}

  async friends(actor: string) {
    const notIn = await blockedIds(this.db, actor);
    const rows = await this.db.meuredFriendship.findMany({
      where: {
        OR: [
          { userAAuthUserId: actor, userBAuthUserId: { notIn } },
          { userBAuthUserId: actor, userAAuthUserId: { notIn } },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => ({
      ...row,
      otherAuthUserId: actor === row.userAAuthUserId ? row.userBAuthUserId : row.userAAuthUserId,
    }));
  }

  async requests(actor: string) {
    const notIn = await blockedIds(this.db, actor);
    const rows = await this.db.meuredFriendRequest.findMany({
      where: {
        status: 'PENDING',
        OR: [
          { fromAuthUserId: actor, toAuthUserId: { notIn } },
          { toAuthUserId: actor, fromAuthUserId: { notIn } },
        ],
      },
      select: { id: true, fromAuthUserId: true, toAuthUserId: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return {
      incoming: rows.filter((row) => row.toAuthUserId === actor),
      outgoing: rows.filter((row) => row.fromAuthUserId === actor),
    };
  }

  async relationship(actor: string, target: string) {
    checkTarget(actor, target);
    if ((await blockedIds(this.db, actor)).includes(target)) return { status: 'UNAVAILABLE', following: false };
    const [friend, pending, follow] = await this.db.$transaction([
      this.db.meuredFriendship.findFirst({ where: pair(actor, target) }),
      this.db.meuredFriendRequest.findFirst({ where: { ...requestsBetween(actor, target), status: 'PENDING' } }),
      this.db.meuredFollow.findFirst({ where: { followerAuthUserId: actor, followeeAuthUserId: target } }),
    ]);
    const status = friend ? 'CONNECTED' : !pending ? 'NONE' : pending.toAuthUserId === actor ? 'INCOMING' : 'PENDING';
    return { status, following: !!follow };
  }

  async discover(actor: string, query = '', cursor = '') {
    if (typeof query !== 'string' || query.length > 100 || typeof cursor !== 'string' || cursor.length > 128) {
      throw new BadRequestException('Búsqueda inválida.');
    }
    const [blocked, friends, pending] = await Promise.all([
      blockedIds(this.db, actor),
      this.friends(actor),
      this.requests(actor),
    ]);
    const exclude = [
      actor,
      ...blocked,
      ...friends.map((row) => row.otherAuthUserId),
      ...pending.incoming.map((row) => row.fromAuthUserId),
      ...pending.outgoing.map((row) => row.toAuthUserId),
    ];
    return directory('discover', { query: query.trim(), cursor, exclude });
  }

  async request(actor: string, target: string) {
    await assertPermission(actor, target, 'allowFriendRequests');
    const result = await this.db.$transaction(async (db) => {
      await lockPair(db, actor, target);
      await assertOpen(db, actor, target);
      const friendship = await db.meuredFriendship.findFirst({ where: pair(actor, target) });
      if (friendship) return { friendship };
      const pending = await db.meuredFriendRequest.findFirst({
        where: { ...requestsBetween(actor, target), status: 'PENDING' },
        select: { id: true, fromAuthUserId: true },
      });
      if (pending && pending.fromAuthUserId !== actor)
        throw new ConflictException('Ya tienes una invitación de esta persona.');
      if (pending) return { request: pending, created: false };
      const request = await db.meuredFriendRequest.create({ data: { fromAuthUserId: actor, toAuthUserId: target } });
      return { request, created: true };
    });
    if (result.created) {
      await this.publisher.publish('meured.graph.friend.requested', {
        actorAuthUserId: actor,
        objectType: 'friendRequest',
        objectId: result.request.id,
        payload: { fromAuthUserId: actor, toAuthUserId: target },
        occurredAt: new Date().toISOString(),
      });
    }
    return { ok: true, ...result };
  }

  async resolve(actor: string, id: string, status: Exclude<MeuredFriendRequestStatus, 'PENDING'>) {
    const owner = status === 'CANCELED' ? { fromAuthUserId: actor } : { toAuthUserId: actor };
    const request = await this.db.meuredFriendRequest.findFirst({ where: { id, ...owner } });
    if (!request) throw new NotFoundException('Invitación no encontrada.');
    const { fromAuthUserId: from, toAuthUserId: to } = request;
    const friendship = await this.db.$transaction(async (db) => {
      await lockPair(db, from, to);
      if (status === 'ACCEPTED') await assertOpen(db, from, to);
      const updated = await db.meuredFriendRequest.updateMany({
        where: { id, ...owner, status: 'PENDING' },
        data: { status, readAt: null },
      });
      if (!updated.count) throw new ConflictException('La invitación ya no está pendiente.');
      if (status !== 'ACCEPTED') return null;
      return db.meuredFriendship.create({ data: pair(from, to) });
    });
    await this.publisher.publish('meured.graph.friend.' + status.toLowerCase(), {
      actorAuthUserId: actor,
      objectType: friendship ? 'friendship' : 'friendRequest',
      objectId: friendship?.id ?? id,
      payload: friendship ? pair(from, to) : { toAuthUserId: to },
      occurredAt: new Date().toISOString(),
    });
    return { ok: true, friendship };
  }

  async remove(actor: string, target: string) {
    checkTarget(actor, target);
    const existing = await this.db.$transaction(async (db) => {
      await lockPair(db, actor, target);
      const row = await db.meuredFriendship.findFirst({ where: pair(actor, target) });
      if (!row) return null;
      await db.meuredFriendRequest.updateMany({
        where: { ...requestsBetween(actor, target), status: 'ACCEPTED', archivedAt: null },
        data: { archivedAt: new Date() },
      });
      return db.meuredFriendship.delete({ where: { id: row.id } });
    });
    if (existing)
      await this.publisher.publish('meured.graph.friend.removed', {
        actorAuthUserId: actor,
        objectType: 'friendship',
        objectId: existing.id,
        payload: pair(actor, target),
        occurredAt: new Date().toISOString(),
      });
    return { ok: true };
  }

  private async inbox(actor: string): Promise<Prisma.MeuredFriendRequestWhereInput> {
    const notIn = await blockedIds(this.db, actor);
    return {
      archivedAt: null,
      OR: [
        { toAuthUserId: actor, fromAuthUserId: { notIn }, status: 'PENDING' },
        { fromAuthUserId: actor, toAuthUserId: { notIn }, status: 'ACCEPTED' },
      ],
    };
  }

  async notifications(actor: string) {
    const rows = await this.db.meuredFriendRequest.findMany({
      where: await this.inbox(actor),
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      read: !!row.readAt,
      date: row.updatedAt,
      otherAuthUserId: row.toAuthUserId === actor ? row.fromAuthUserId : row.toAuthUserId,
    }));
  }

  async unread(actor: string) {
    const count = await this.db.meuredFriendRequest.count({ where: { ...(await this.inbox(actor)), readAt: null } });
    return { count };
  }

  async read(actor: string, id: string) {
    const count = await this.db.$executeRaw`
      UPDATE "MeuredFriendRequest" SET "readAt" = CURRENT_TIMESTAMP
      WHERE "archivedAt" IS NULL AND "readAt" IS NULL AND (${id} = 'all' OR "id" = ${id})
        AND (("toAuthUserId" = ${actor} AND "status" = 'PENDING')
          OR ("fromAuthUserId" = ${actor} AND "status" = 'ACCEPTED'))
    `;
    return { count };
  }
}
