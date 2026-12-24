-- Scope external post identities to the author. The new rule is looser than the
-- global one it replaces, so existing rows always satisfy it.
CREATE UNIQUE INDEX "Post_authorId_source_externalId_key" ON "Post"("authorId", "source", "externalId");
DROP INDEX "Post_source_externalId_key";
