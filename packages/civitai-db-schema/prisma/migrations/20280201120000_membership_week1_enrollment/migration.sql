-- One row per member in the week-1 membership nudge test. The membership-week1-nudge job writes it
-- and scripts/experiments/readout.ts reads it. The job returns before touching it while its
-- experiment flag is off, so apply this any time before the flag is turned on.
--
-- No foreign key to "User": adding one locks "User" while it validates.
CREATE TABLE IF NOT EXISTS "MembershipWeek1Enrollment" (
  "userId" INTEGER NOT NULL,
  "segment" TEXT NOT NULL,
  "variant" TEXT NOT NULL,
  "grantAt" TIMESTAMP(3) NOT NULL,
  "activeDays" INTEGER NOT NULL DEFAULT 0,
  "activityReadThrough" TIMESTAMP(3) NOT NULL,
  "day1NoticeAt" TIMESTAMP(3),
  "day3NoticeAt" TIMESTAMP(3),
  "day5NoticeAt" TIMESTAMP(3),
  "emailAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MembershipWeek1Enrollment_pkey" PRIMARY KEY ("userId")
);
