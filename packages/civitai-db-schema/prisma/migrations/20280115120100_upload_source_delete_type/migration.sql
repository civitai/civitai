-- Step 3 of 4. Apply after the deploy whose client knows the value, before any slice flag is on.
ALTER TYPE "JobQueueType" ADD VALUE IF NOT EXISTS 'UploadSourceDelete';
