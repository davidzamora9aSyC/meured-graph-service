import { assertOpen, assertPermission, blockedIds, checkTarget, lockPair, pair, requestsBetween } from './access';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MeuredContext } from './graph.types';
import { RabbitPublisher } from '../rabbitmq/rabbitmq.publisher';

@Injectable()
export class GraphService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: RabbitPublisher,
  ) {}

  async follow(context: MeuredContext, targetAuthUserId: string) {
    const actor = context.authUserId;
    await assertPermission(actor, targetAuthUserId, 'allowFollowers');
    const follow = await this.prisma.$transaction(async (db) => {
      await lockPair(db, actor, targetAuthUserId);
      await assertOpen(db, actor, targetAuthUserId);
      const link = { followerAuthUserId: actor, followeeAuthUserId: targetAuthUserId };
      return db.meuredFollow.upsert({
        where: { followerAuthUserId_followeeAuthUserId: link },
        create: link,
        update: {},
      });
    });

    await this.publisher.publish('meured.graph.follow.created', {
      actorAuthUserId: context.authUserId,
      objectType: 'follow',
      objectId: follow.id,
      payload: { followerAuthUserId: follow.followerAuthUserId, followeeAuthUserId: follow.followeeAuthUserId },
      occurredAt: follow.createdAt.toISOString(),
    });
    return { ok: true, follow };
  }

  async unfollow(context: MeuredContext, targetAuthUserId: string) {
    const existing = await this.prisma.meuredFollow.findUnique({
      where: {
        followerAuthUserId_followeeAuthUserId: {
          followerAuthUserId: context.authUserId,
          followeeAuthUserId: targetAuthUserId,
        },
      },
      select: { id: true },
    });
    await this.prisma.meuredFollow.deleteMany({
      where: { followerAuthUserId: context.authUserId, followeeAuthUserId: targetAuthUserId },
    });

    if (existing)
      await this.publisher.publish('meured.graph.follow.deleted', {
        actorAuthUserId: context.authUserId,
        objectType: 'follow',
        objectId: existing.id,
        payload: { followerAuthUserId: context.authUserId, followeeAuthUserId: targetAuthUserId },
        occurredAt: new Date().toISOString(),
      });
    return { ok: true };
  }

  async listFollowing(context: MeuredContext) {
    return this.prisma.meuredFollow.findMany({
      where: {
        followerAuthUserId: context.authUserId,
        followeeAuthUserId: { notIn: await blockedIds(this.prisma, context.authUserId) },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listFollowers(context: MeuredContext) {
    return this.prisma.meuredFollow.findMany({
      where: {
        followeeAuthUserId: context.authUserId,
        followerAuthUserId: { notIn: await blockedIds(this.prisma, context.authUserId) },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async block(context: MeuredContext, blockedAuthUserId: string) {
    const actor = context.authUserId;
    checkTarget(actor, blockedAuthUserId);
    const { block, friendship, follows } = await this.prisma.$transaction(async (db) => {
      await lockPair(db, actor, blockedAuthUserId);
      const link = { blockerAuthUserId: actor, blockedAuthUserId };
      const block = await db.meuredBlock.upsert({
        where: { blockerAuthUserId_blockedAuthUserId: link },
        create: link,
        update: {},
      });
      const requests = requestsBetween(actor, blockedAuthUserId);
      await db.meuredFriendRequest.updateMany({
        where: { ...requests, status: 'PENDING' },
        data: { status: 'CANCELED' },
      });
      await db.meuredFriendRequest.updateMany({
        where: { ...requests, status: 'ACCEPTED', archivedAt: null },
        data: { archivedAt: new Date() },
      });
      const friendship = await db.meuredFriendship.findFirst({ where: pair(actor, blockedAuthUserId) });
      if (friendship) await db.meuredFriendship.delete({ where: { id: friendship.id } });
      const follows = await db.meuredFollow.findMany({
        where: {
          OR: [
            { followerAuthUserId: actor, followeeAuthUserId: blockedAuthUserId },
            { followerAuthUserId: blockedAuthUserId, followeeAuthUserId: actor },
          ],
        },
      });
      await db.meuredFollow.deleteMany({ where: { id: { in: follows.map((row) => row.id) } } });
      return { block, friendship, follows };
    });
    const occurredAt = new Date().toISOString();
    if (friendship)
      await this.publisher.publish('meured.graph.friend.removed', {
        actorAuthUserId: actor,
        objectType: 'friendship',
        objectId: friendship.id,
        payload: pair(actor, blockedAuthUserId),
        occurredAt,
      });
    for (const follow of follows)
      await this.publisher.publish('meured.graph.follow.deleted', {
        actorAuthUserId: follow.followerAuthUserId,
        objectType: 'follow',
        objectId: follow.id,
        payload: { followerAuthUserId: follow.followerAuthUserId, followeeAuthUserId: follow.followeeAuthUserId },
        occurredAt,
      });

    await this.publisher.publish('meured.graph.block.created', {
      actorAuthUserId: context.authUserId,
      objectType: 'block',
      objectId: block.id,
      payload: { blockerAuthUserId: block.blockerAuthUserId, blockedAuthUserId: block.blockedAuthUserId },
      occurredAt: block.createdAt.toISOString(),
    });
    return { ok: true, block };
  }

  async unblock(context: MeuredContext, blockedAuthUserId: string) {
    const existing = await this.prisma.meuredBlock.findUnique({
      where: {
        blockerAuthUserId_blockedAuthUserId: {
          blockerAuthUserId: context.authUserId,
          blockedAuthUserId,
        },
      },
      select: { id: true },
    });
    await this.prisma.meuredBlock.deleteMany({
      where: { blockerAuthUserId: context.authUserId, blockedAuthUserId },
    });

    await this.publisher.publish('meured.graph.block.deleted', {
      actorAuthUserId: context.authUserId,
      objectType: 'block',
      objectId: existing?.id ?? `${context.authUserId}:${blockedAuthUserId}`,
      payload: { blockerAuthUserId: context.authUserId, blockedAuthUserId },
      occurredAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  listBlocks(context: MeuredContext) {
    return this.prisma.meuredBlock.findMany({
      where: { blockerAuthUserId: context.authUserId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listSuggestions(context: MeuredContext) {
    return this.prisma.meuredGraphSuggestion.findMany({
      where: {
        authUserId: context.authUserId,
        suggestedAuthUserId: { notIn: await blockedIds(this.prisma, context.authUserId) },
      },
      orderBy: [{ score: 'desc' }, { computedAt: 'desc' }],
      take: 50,
    });
  }

  async getAudienceForActor(actorAuthUserId: string) {
    if (!actorAuthUserId) return { recipients: [] as string[] };

    const [followers, friendships, blocks] = await Promise.all([
      this.prisma.meuredFollow.findMany({
        where: { followeeAuthUserId: actorAuthUserId },
        select: { followerAuthUserId: true },
        take: 5000,
      }),
      this.prisma.meuredFriendship.findMany({
        where: {
          OR: [{ userAAuthUserId: actorAuthUserId }, { userBAuthUserId: actorAuthUserId }],
        },
        select: { userAAuthUserId: true, userBAuthUserId: true },
        take: 5000,
      }),
      this.prisma.meuredBlock.findMany({
        where: {
          OR: [{ blockerAuthUserId: actorAuthUserId }, { blockedAuthUserId: actorAuthUserId }],
        },
        select: { blockerAuthUserId: true, blockedAuthUserId: true },
        take: 5000,
      }),
    ]);

    const blockedPairs = new Set<string>();
    for (const block of blocks) {
      blockedPairs.add(`${block.blockerAuthUserId}:${block.blockedAuthUserId}`);
    }

    const recipients = new Set<string>();
    for (const row of followers) {
      recipients.add(row.followerAuthUserId);
    }
    for (const fr of friendships) {
      const other = fr.userAAuthUserId === actorAuthUserId ? fr.userBAuthUserId : fr.userAAuthUserId;
      recipients.add(other);
    }

    recipients.delete(actorAuthUserId);

    const filtered = Array.from(recipients).filter((recipientId) => {
      if (blockedPairs.has(`${actorAuthUserId}:${recipientId}`)) return false;
      if (blockedPairs.has(`${recipientId}:${actorAuthUserId}`)) return false;
      return true;
    });

    return { recipients: filtered };
  }
}
