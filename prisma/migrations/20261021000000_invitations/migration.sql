ALTER TABLE "meured_graph"."MeuredFriendRequest"
  ADD COLUMN "readAt" TIMESTAMP(3),
  ADD COLUMN "archivedAt" TIMESTAMP(3);

WITH ranked AS (
  SELECT "id", ROW_NUMBER() OVER (
    PARTITION BY LEAST("fromAuthUserId", "toAuthUserId"), GREATEST("fromAuthUserId", "toAuthUserId")
    ORDER BY "createdAt", "id"
  ) AS position
  FROM "meured_graph"."MeuredFriendRequest"
  WHERE "status" = 'PENDING'
)
UPDATE "meured_graph"."MeuredFriendRequest" r SET "status" = 'CANCELED', "updatedAt" = NOW()
WHERE r."status" = 'PENDING' AND (
  r."id" IN (SELECT "id" FROM ranked WHERE position > 1)
  OR r."fromAuthUserId" = r."toAuthUserId"
  OR EXISTS (
    SELECT 1 FROM "meured_graph"."MeuredFriendship" f
    WHERE f."userAAuthUserId" IN (r."fromAuthUserId", r."toAuthUserId")
      AND f."userBAuthUserId" IN (r."fromAuthUserId", r."toAuthUserId")
  )
  OR EXISTS (
    SELECT 1 FROM "meured_graph"."MeuredBlock" b
    WHERE b."blockerAuthUserId" IN (r."fromAuthUserId", r."toAuthUserId")
      AND b."blockedAuthUserId" IN (r."fromAuthUserId", r."toAuthUserId")
  )
);

UPDATE "meured_graph"."MeuredFriendRequest" SET "archivedAt" = NOW() WHERE "status" = 'ACCEPTED';

CREATE UNIQUE INDEX "MeuredFriendRequest_pending_pair_key"
  ON "meured_graph"."MeuredFriendRequest" (LEAST("fromAuthUserId", "toAuthUserId"), GREATEST("fromAuthUserId", "toAuthUserId"))
  WHERE "status" = 'PENDING';
