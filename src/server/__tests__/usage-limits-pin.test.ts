import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionUser } from '~/types/session';
import type { RateLimit } from '~/server/utils/rate-limit-window';
import { postRateLimits } from '~/server/schema/post.schema';
import { articleRateLimits } from '~/server/schema/article.schema';
import { commentRateLimits } from '~/server/schema/commentv3.schema';
import { reactionRateLimits } from '~/server/schema/reaction.schema';
import { resourceLoadRateLimits } from '~/server/routers/resource-load.router';
import {
  buildCreatorScoreUnlocks,
  compiledCreatorScoreUnlockInputs,
} from '~/server/services/creator-score-unlocks.service';
import {
  getDailyPostLimit,
  resetUsageLimitConfigCache,
  resolveUsageLimitRules,
} from '~/server/services/usage-limit-config.service';
import { getUsageLimitDef, type UsageLimitRef } from '~/shared/constants/usage-limits';

/**
 * The limits, 429 messages and unlock labels served before the usage-limit registry, pinned as
 * literals. With no KeyValue override (the db mock finds no row) the registry must serve exactly
 * these. Each cell is
 * `period:limit` per applied rule, `#n` naming the rule's message in MESSAGES.
 */

const MESSAGES = [
  'New accounts have a lower hourly posting limit on their first day.',
  "You've reached today's limit of 20 posts. Limits rise at Creator Scores of 1,000 and 5,000, and members get double.",
  'You need to wait 24 hours after creating your account to create articles.',
  'You can only queue a few model loads an hour. Try again shortly.',
  'Loading models is a member benefit.',
  "You've reached today's limit of 40 posts. Limits rise at Creator Scores of 1,000 and 5,000.",
  "You've reached today's limit of 60 posts. Limits rise at a Creator Score of 5,000, and members get double.",
  "You've reached today's limit of 120 posts. Limits rise at a Creator Score of 5,000.",
  "You've reached today's limit of 150 posts. Members get double.",
  "You've reached today's limit of 300 posts.",
];

type Group = 'posts' | 'articles' | 'comments' | 'reactions' | 'resourceLoads';
type Row = [
  age: 'new' | 'old',
  score: number,
  tier: string,
  dailyPostLimit: number,
  served: Record<Group, string>
];

// prettier-ignore
const ROWS: Row[] = [
  ['new', 0, 'none', 20, {"posts":"3600:2#0 86400:20#1","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 0, 'free', 20, {"posts":"3600:2#0 86400:20#1","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 0, 'founder', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 0, 'bronze', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 0, 'silver', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 0, 'gold', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 999, 'none', 20, {"posts":"3600:2#0 86400:20#1","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 999, 'free', 20, {"posts":"3600:2#0 86400:20#1","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 999, 'founder', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 999, 'bronze', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 999, 'silver', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 999, 'gold', 40, {"posts":"3600:2#0 86400:40#5","articles":"3600:0#2 86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 1000, 'none', 60, {"posts":"3600:2#0 86400:60#6","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 1000, 'free', 60, {"posts":"3600:2#0 86400:60#6","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 1000, 'founder', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 1000, 'bronze', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 1000, 'silver', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 1000, 'gold', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 4999, 'none', 60, {"posts":"3600:2#0 86400:60#6","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 4999, 'free', 60, {"posts":"3600:2#0 86400:60#6","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 4999, 'founder', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 4999, 'bronze', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 4999, 'silver', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 4999, 'gold', 120, {"posts":"3600:2#0 86400:120#7","articles":"3600:0#2 86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 5000, 'none', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 5000, 'free', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 5000, 'founder', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 5000, 'bronze', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 5000, 'silver', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 5000, 'gold', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 9999, 'none', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 9999, 'free', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 9999, 'founder', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 9999, 'bronze', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 9999, 'silver', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 9999, 'gold', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 10000, 'none', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 10000, 'free', 150, {"posts":"3600:2#0 86400:150#8","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['new', 10000, 'founder', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['new', 10000, 'bronze', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['new', 10000, 'silver', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['new', 10000, 'gold', 300, {"posts":"3600:2#0 86400:300#9","articles":"3600:0#2 86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 0, 'none', 20, {"posts":"86400:20#1","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 0, 'free', 20, {"posts":"86400:20#1","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 0, 'founder', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 0, 'bronze', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 0, 'silver', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 0, 'gold', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 999, 'none', 20, {"posts":"86400:20#1","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 999, 'free', 20, {"posts":"86400:20#1","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 999, 'founder', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 999, 'bronze', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 999, 'silver', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 999, 'gold', 40, {"posts":"86400:40#5","articles":"86400:3","comments":"3600:10 86400:40","reactions":"60:60 600:300 3600:1000 86400:5000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 1000, 'none', 60, {"posts":"86400:60#6","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 1000, 'free', 60, {"posts":"86400:60#6","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 1000, 'founder', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 1000, 'bronze', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 1000, 'silver', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 1000, 'gold', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 4999, 'none', 60, {"posts":"86400:60#6","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 4999, 'free', 60, {"posts":"86400:60#6","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 4999, 'founder', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 4999, 'bronze', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 4999, 'silver', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 4999, 'gold', 120, {"posts":"86400:120#7","articles":"86400:5","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 5000, 'none', 150, {"posts":"86400:150#8","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 5000, 'free', 150, {"posts":"86400:150#8","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 5000, 'founder', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 5000, 'bronze', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 5000, 'silver', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 5000, 'gold', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 9999, 'none', 150, {"posts":"86400:150#8","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 9999, 'free', 150, {"posts":"86400:150#8","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 9999, 'founder', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 9999, 'bronze', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 9999, 'silver', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 9999, 'gold', 300, {"posts":"86400:300#9","articles":"86400:10","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 10000, 'none', 150, {"posts":"86400:150#8","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 10000, 'free', 150, {"posts":"86400:150#8","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:0#4"}],
  ['old', 10000, 'founder', 300, {"posts":"86400:300#9","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
  ['old', 10000, 'bronze', 300, {"posts":"86400:300#9","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:3"}],
  ['old', 10000, 'silver', 300, {"posts":"86400:300#9","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:6"}],
  ['old', 10000, 'gold', 300, {"posts":"86400:300#9","articles":"86400:20","comments":"3600:60 86400:480","reactions":"60:100 600:500 3600:1500 86400:8000","resourceLoads":"3600:3#3 86400:10"}],
];

const UNLOCKS = [
  {
    key: 'daily-posts:1000',
    minScore: 1000,
    label: 'Post up to 60 times a day (120 as a member)',
  },
  {
    key: 'comment-rate-limit',
    minScore: 1000,
    label: 'Higher comment limits',
  },
  {
    key: 'reaction-rate-limit',
    minScore: 1000,
    label: 'Higher reaction limits',
  },
  {
    key: 'daily-articles:1000',
    minScore: 1000,
    label: 'Publish up to 5 articles a day',
  },
  {
    key: 'daily-posts:5000',
    minScore: 5000,
    label: 'Post up to 150 times a day (300 as a member)',
  },
  {
    key: 'daily-articles:5000',
    minScore: 5000,
    label: 'Publish up to 10 articles a day',
  },
  {
    key: 'daily-articles:10000',
    minScore: 10000,
    label: 'Publish up to 20 articles a day',
  },
];

const sources: Record<Group, UsageLimitRef> = {
  posts: postRateLimits,
  articles: articleRateLimits,
  comments: commentRateLimits,
  reactions: reactionRateLimits,
  resourceLoads: resourceLoadRateLimits,
};

async function servedRules(group: Group, user: SessionUser): Promise<RateLimit[]> {
  return resolveUsageLimitRules(sources[group].usageLimitIds, user);
}

function encode(rules: RateLimit[]) {
  return [...rules]
    .sort((a, b) => a.period - b.period)
    .map((rule) => {
      const message =
        rule.errorMessage === undefined ? '' : `#${MESSAGES.indexOf(rule.errorMessage)}`;
      return `${rule.period}:${rule.limit}${message}`;
    })
    .join(' ');
}

function userFor(age: Row[0], score: number, tier: string) {
  return {
    id: 1,
    isModerator: false,
    createdAt: age === 'new' ? new Date() : new Date('2024-01-01T00:00:00Z'),
    tier: tier === 'none' ? undefined : tier,
    meta: { scores: { total: score } },
  } as SessionUser;
}

beforeEach(() => resetUsageLimitConfigCache());

describe('usage limits served today', () => {
  it.each(ROWS)(
    '%s account, score %i, tier %s',
    async (age, score, tier, dailyPostLimit, served) => {
      const user = userFor(age, score, tier);
      const actual: Record<string, string> = {};
      for (const group of Object.keys(served) as Group[])
        actual[group] = encode(await servedRules(group, user));
      expect(actual).toEqual(served);
      expect(await getDailyPostLimit(user)).toBe(dailyPostLimit);
    }
  );

  // What a refusal carries: product limits send counts, abuse limits only an id and a retry time.
  it('serves each entry under its id and kind', async () => {
    const user = userFor('new', 0, 'bronze');
    const served = [];
    for (const group of Object.keys(sources) as Group[])
      for (const rule of await servedRules(group, user)) served.push(`${rule.id}:${rule.kind}`);
    expect(served).toEqual([
      'posts.hourly:product',
      'posts.daily:product',
      'articles.first-day:abuse',
      'articles.daily:abuse',
      'comments.hourly:product',
      'comments.daily:product',
      'reactions.minute:abuse',
      'reactions.ten-minutes:abuse',
      'reactions.hourly:abuse',
      'reactions.daily:abuse',
      'resource-loads.daily:abuse',
      'resource-loads.hourly:abuse',
    ]);
  });

  it('caps auto-label per minute, the same for everyone', async () => {
    for (const user of [userFor('new', 0, 'none'), userFor('old', 10_000, 'gold')]) {
      const rules = await resolveUsageLimitRules(
        ['auto-label.upload', 'auto-label.submit', 'auto-label.poll'],
        user
      );
      expect(rules.map((rule) => `${rule.id} ${rule.period}:${rule.limit}`)).toEqual([
        'auto-label.upload 60:1000',
        'auto-label.submit 60:100',
        'auto-label.poll 60:1500',
      ]);
    }
  });

  it('lists the same posting, comment, reaction and article unlocks', () => {
    const unlocks = buildCreatorScoreUnlocks(compiledCreatorScoreUnlockInputs)
      .filter((unlock) => /^(daily-|comment-rate|reaction-rate)/.test(unlock.key))
      .map(({ key, minScore, label }) => ({ key, minScore, label }));
    expect(unlocks).toEqual(UNLOCKS);
  });
});

/**
 * Migration pin for civitai/civitai#11485: each limit as it was enforced before it had a registry entry (a literal rule,
 * or the service's own constant, on origin/main). With no override the entry must serve exactly
 * this: `<window seconds or type>:<limit>`.
 */
// prettier-ignore
const SITE_LIMITS_BEFORE: Record<string, string> = {
  'account.buzz-transaction-reads': '3600:120',
  'account.crypto-deposit-addresses': '3600:60',
  'account.crypto-deposit-checks': '60:1',
  'account.email-changes': '86400:2',
  'account.hidden-model-search': '60:30',
  'account.onboarding-profile': '3600:10',
  'account.plan-change-previews': '600:20',
  'account.transaction-exports': '3600:60',
  'account.verification-emails': '3600:3',
  'api.v1.creator-engagement': '60:30',
  'api.v1.reads': '60:120',
  'api.v1.verify': '60:30',
  'articles.reframes': '60:30',
  'articles.share-links': '3600:10',
  'articles.shared-reads': '60:30',
  'auto-label.daily-items': 'utc-day:1200',
  'challenges.daily': '86400:5',
  'chat.messages-hourly': '3600:100',
  'chat.messages-hourly-new-account': '3600:20',
  'comments.mutes-daily': '86400:300',
  'comments.mutes-hourly': '3600:60',
  'content.bandcamp-embeds': '3600:30',
  'content.embed-checks': '3600:300',
  'cosmetics.event-decorations': '60:120',
  'crucibles.judging-actions': '60:60',
  'crucibles.judging-reads': '60:120',
  'crucibles.judging-statuses': '60:60',
  'downloads.daily': '86400:1000',
  'events.hat-removals': '60:10',
  'events.points-reads': '60:60',
  'events.settings': '60:20',
  'events.tree-farm-reads': '60:60',
  'feedback.feature-comment-list-reads': '60:120',
  'feedback.feature-comment-reads': '60:30',
  'feedback.feature-vote-reads': '60:30',
  'feedback.feature-votes': '60:30',
  'feedback.hourly': '3600:5',
  'feedback.platform-daily': '86400:40',
  'feedback.platform-hourly': '3600:10',
  'feedback.platform-status-reads': '60:60',
  'generation-disputes.attempts-hourly': '3600:30',
  'generation-disputes.daily': '86400:3',
  'generation.boost-cost-reads': '60:120',
  'generation.model-download-status-reads': '60:60',
  'generation.model-residency-reads': '60:120',
  'gifts.version-claims': '60:10',
  'gifts.version-mints': '3600:20',
  'gifts.version-removals': '3600:100',
  'hat-turf.actions': '60:60',
  'hat-turf.settings': '60:20',
  'images.acceptable-minor-updates': '3600:30',
  'images.minor-review-requests': '86400:5',
  'images.owner-minor-flags': '3600:30',
  'is-this-ai.watermark-checks': '600:10',
  'is-this-ai.watermark-status': '60:120',
  'media.own-retracted-reads': '60:600',
  'merch.claim-attempts': '600:20',
  'models.gallery-hidden-users': '3600:100',
  'models.sfw-face-checks': '3600:300',
  'models.sfw-face-drafts': '3600:20',
  'moderation.comp-gifts': '86400:10',
  'moderation.creator-score-grants': '86400:20',
  'moderation.membership-codes': '86400:10',
  'music.reads': '60:120',
  'music.search': '60:60',
  // The search bar's keystroke search: the /api/search per-user ceiling (site-search-rate-limit.ts).
  'music.search-as-you-type': '60:300',
  'post-intents.hourly': '3600:20',
  'posts.batch-draft-checks': '3600:60',
  'posts.batch-scan-status': '3600:1200',
  'posts.batch-schedules': '3600:30',
  'posts.batch-upload-removals': '3600:600',
  'posts.batch-uploads': '3600:600',
  'posts.planner': '600:60',
  'prizes.claims': '60:30',
  'rating-disputes.daily': '86400:3',
  'reports.feature-requests': '86400:5',
  'reports.site-appeals': '86400:5',
  'reports.takedown-requests': '3600:10',
  'search.feedback': '3600:30',
  'search.image-searches-site-daily': '86400:10000',
  'search.image-searches-user-daily': '86400:1000',
  'search.image-upload-search': '60:60',
  'search.image-upload-status': '60:120',
  'search.image-uploads-daily': '86400:50',
  'search.image-uploads-site-daily': '86400:5000',
  'search.image-uploads-ten-minutes': '600:10',
  'search.image-uploads-user-daily': '86400:100',
  'search.own-images': '60:20',
  'search.semantic': '60:60',
  'search.semantic-signed-out': '60:20',
  'service-deals.attachments-daily': '86400:100',
  'service-deals.attachments-hourly': '3600:30',
  'service-deals.prompt-expansions': '3600:60',
  'service-deals.review-edits': '3600:10',
  'service-deals.review-images': '3600:20',
  'storylines.continuations': '3600:30',
  'storylines.text-edits': '3600:300',
  'training.epoch-archive-reads': '60:30',
  'training.run-state-reads': '60:300',
  'training.trigger-word-audits-daily': '86400:100',
  'training.trigger-word-audits-minute': '60:10',
};

describe('site limits moved onto the registry', () => {
  it.each(Object.entries(SITE_LIMITS_BEFORE))('%s serves %s', (id, served) => {
    const def = getUsageLimitDef(id);
    const window = def.window.type === 'rolling' ? def.window.seconds : def.window.type;
    expect(`${window}:${def.base}`).toBe(served);
  });
});
