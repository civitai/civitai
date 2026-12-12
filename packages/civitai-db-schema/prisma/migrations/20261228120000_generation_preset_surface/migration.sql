-- The generator surface a preset shows under. `ecosystem` is left as it is: earlier releases read
-- and write only it, so the code reads a preset's surface from `ecosystem` while they can run.
ALTER TABLE "GenerationPreset" ADD COLUMN "surface" TEXT;

-- Ecosystem keys equal their surface key except for the split families' builds.
UPDATE "GenerationPreset"
SET "surface" = CASE "ecosystem"
  WHEN 'WanVideo1_3B_T2V' THEN 'WanVideo'
  WHEN 'WanVideo14B_T2V' THEN 'WanVideo'
  WHEN 'WanVideo14B_I2V_480p' THEN 'WanVideo'
  WHEN 'WanVideo14B_I2V_720p' THEN 'WanVideo'
  WHEN 'WanVideo-22-TI2V-5B' THEN 'WanVideo'
  WHEN 'WanVideo-22-I2V-A14B' THEN 'WanVideo'
  WHEN 'WanVideo-22-T2V-A14B' THEN 'WanVideo'
  WHEN 'WanVideo-25-T2V' THEN 'WanVideo'
  WHEN 'WanVideo-25-I2V' THEN 'WanVideo'
  WHEN 'WanVideo27' THEN 'WanVideo'
  WHEN 'WanImage27' THEN 'WanImage'
  WHEN 'Flux2Klein_9B' THEN 'Flux2Klein'
  WHEN 'Flux2Klein_9B_base' THEN 'Flux2Klein'
  WHEN 'Flux2Klein_4B' THEN 'Flux2Klein'
  WHEN 'Flux2Klein_4B_base' THEN 'Flux2Klein'
  WHEN 'Flux3Klein_base' THEN 'Flux3Klein'
  WHEN 'LTXV2' THEN 'LTXV'
  WHEN 'LTXV23' THEN 'LTXV'
  WHEN 'LTXV25' THEN 'LTXV'
  WHEN 'ZImageTurbo' THEN 'ZImage'
  WHEN 'ZImageBase' THEN 'ZImage'
  ELSE "ecosystem"
END
WHERE "surface" IS NULL;
