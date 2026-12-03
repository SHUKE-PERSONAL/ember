ALTER TABLE "ApiKey" ADD COLUMN "keyLookup" TEXT;

CREATE UNIQUE INDEX "ApiKey_keyLookup_key" ON "ApiKey"("keyLookup");
