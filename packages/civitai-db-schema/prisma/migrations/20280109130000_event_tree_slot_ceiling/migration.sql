-- Tree Farm line size is tunable (KeyValue `tree-farm:line-slots`, up to TREE_LINE_SLOTS_MAX = 12).
-- Widen the slot CHECK from 0..2 to 0..11. Safe in either order with the code: until this is applied,
-- staging a slot past 2 is refused by the old CHECK and the line keeps 3 trees.
ALTER TABLE "EventTree" DROP CONSTRAINT IF EXISTS "EventTree_slot_check";
ALTER TABLE "EventTree"
  ADD CONSTRAINT "EventTree_slot_check" CHECK ("slot" IS NULL OR "slot" BETWEEN 0 AND 11);
