#!/usr/bin/env node

/**
 * Moderator Actions - User moderation skill via tRPC API
 *
 * Commands:
 *   user <id|username>              Look up user info
 *   ban <id|username> <true|false>  Ban (true) or unban (false); a no-op if already so
 *   contest-ban <id|username> <true|false>  Participation ban: contests, challenges, crucibles, events, leaderboards
 *   mute <id|username> <true|false> Mute (true) or unmute (false); a no-op if already so
 *   leaderboard <id|username> <bool> Set leaderboard eligibility
 *   remove-content <id|username>    Remove all user content
 *   dm <id|username>                Message a user as Civitai Moderation (--as-self: from your account)
 *   inbox                           Civitai Moderation threads awaiting a reply (--all: every thread)
 *   thread <id|username>            A user's Civitai Moderation thread, with who sent each message
 *   creator-program-ban <id|username> <set|clear>  Ban from / unban from the Creator Program
 *   end-buzz-membership <id|username>  End a Buzz-purchased membership now
 *
 * Options:
 *   --json                Output raw JSON
 *   --dry-run             Preview without making changes
 *   --reason <code>       Ban reason code
 *   --message <text>      External message for user / DM content
 *   --internal <text>     Internal notes (the required audit reason for contest-ban,
 *                         creator-program-ban and end-buzz-membership)
 *   --gate <ref>          Approval this acts on, e.g. a hub card id (creator-program-ban)
 *   --key <key>           dm: idempotency key from an earlier attempt, so a retry sends once
 *   --as-self             dm: send from your own account instead of Civitai Moderation
 *   --all                 inbox: every thread, not only those awaiting a reply
 */

import { randomUUID } from 'node:crypto';

import {
  requireApiKey, trpcCall, lookupUser, getModUserId, formatUser, API_URL, API_KEY, run,
} from './lib.mjs';

requireApiKey();

// Ban reason codes
const BAN_REASONS = [
  'SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining',
  'SexualPOI', 'Bestiality', 'Scat', 'Nudify', 'Harassment', 'SpamBot',
  'LeaderboardCheating', 'BuzzCheating', 'RRDViolation', 'Other'
];

// Parse arguments
const args = process.argv.slice(2);
let command = null;
let targetInput = null;
let arg2 = null;
let jsonOutput = false;
let dryRun = false;
let reasonCode = null;
let messageText = null;
let internalNotes = null;
let gateRef = null;
let idempotencyKey = null;
let asSelf = false;
let allThreads = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--json') {
    jsonOutput = true;
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--reason') {
    reasonCode = args[++i];
  } else if (arg === '--message') {
    messageText = args[++i];
  } else if (arg === '--internal') {
    internalNotes = args[++i];
  } else if (arg === '--gate') {
    gateRef = args[++i];
  } else if (arg === '--key') {
    idempotencyKey = args[++i];
  } else if (arg === '--as-self') {
    asSelf = true;
  } else if (arg === '--all') {
    allThreads = true;
  } else if (!command) {
    command = arg;
  } else if (!targetInput) {
    targetInput = arg;
  } else if (!arg2) {
    arg2 = arg;
  }
}

function showUsage() {
  console.error(`Usage: node query.mjs <command> [options]

Commands:
  user <id|username>              Look up user info
  ban <id|username> <true|false>  Ban (true) or unban (false); a no-op if already so
  contest-ban <id|username> <true|false>  Participation ban: contests, challenges, crucibles, events, leaderboards
  mute <id|username> <true|false> Mute (true) or unmute (false); a no-op if already so
  leaderboard <id|username> <bool> Set leaderboard eligibility
  remove-content <id|username>    Remove all user content
  dm <id|username>                Message a user as Civitai Moderation; prints an
                                  idempotency key to pass back with --key on a retry
                                  (needs the user.message.asCivitai permission)
  inbox                           Civitai Moderation threads awaiting a reply
  thread <id|username>            A user's Civitai Moderation thread
  creator-program-ban <id|username> <set|clear>
                                  Ban from / unban from the Creator Program
                                  (needs the user.creatorProgram.ban permission)
  end-buzz-membership <id|username>
                                  End a Buzz-purchased membership now; moves no Buzz
                                  (needs the user.membership.code permission)

Options:
  --json                Output raw JSON
  --dry-run             Preview without making changes
  --reason <code>       Ban reason code
  --message <text>      External message for user / DM content
  --internal <text>     Internal notes; the required reason for creator-program-ban
                        and end-buzz-membership
  --gate <ref>          Approval this acts on (creator-program-ban), e.g. a hub card id
  --key <key>           dm: reuse the key an earlier attempt printed, so a retry sends once
  --as-self             dm: send from your own account (the old behaviour)
  --all                 inbox: every thread, newest first

Ban Reason Codes:
  ${BAN_REASONS.join(', ')}

Examples:
  node query.mjs user 3879899
  node query.mjs user unfazedanomaly964
  node query.mjs ban 3879899 true --reason Other --message "ToS violation"
  node query.mjs mute 3879899 false
  node query.mjs leaderboard 3879899 false
  node query.mjs remove-content 3879899 --dry-run
  node query.mjs dm 3879899 --message "Hello, this is a message from the mod team"
  node query.mjs inbox
  node query.mjs thread 3879899
  node query.mjs creator-program-ban 12345 set --internal "Counterparty farming" --gate hub:request:abc
  node query.mjs end-buzz-membership 12345 --internal "Buzz refunded by support" --dry-run

Configuration:
  Set CIVITAI_API_KEY and CIVITAI_API_URL in .claude/skills/mod-actions/.env
  See .env-example for details.`);
  process.exit(1);
}

if (!command) showUsage();

// Always an explicit end state: a bare toggle retried, or sent from a stale read, flips it back.
async function setBan(userId, setTo, options) {
  const input = { id: userId, setTo };
  if (options.contest) input.type = 'contest';
  if (options.reasonCode) input.reasonCode = options.reasonCode;
  if (options.message) input.detailsExternal = options.message;
  if (options.internal) input.detailsInternal = options.internal;
  return await trpcCall('user.toggleBan', input, 'POST');
}

async function setMute(userId, setTo) {
  return await trpcCall('user.toggleMute', { id: userId, setTo }, 'POST');
}

function parseSetTo(value) {
  const v = value?.toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : null;
}

// Set leaderboard eligibility
async function setLeaderboardEligibility(userId, eligible) {
  return await trpcCall('user.setLeaderboardEligibility', { id: userId, setTo: eligible }, 'POST');
}

// Remove all content
async function removeAllContent(userId) {
  return await trpcCall('user.removeAllContent', { id: userId }, 'POST');
}

// Create or find a 1-on-1 chat between the mod and a target user
async function createOrFindChat(modUserId, targetUserId) {
  return await trpcCall('chat.createChat', { userIds: [modUserId, targetUserId] }, 'POST');
}

// Send a message in a chat
async function sendChatMessage(chatId, content) {
  return await trpcCall('chat.createMessage', {
    chatId,
    content,
    contentType: 'Markdown',
  }, 'POST');
}

// Send a DM to a user (create chat + send message)
async function sendDm(targetUserId, message) {
  const modUserId = await getModUserId();
  const chat = await createOrFindChat(modUserId, targetUserId);
  const chatId = chat.id;
  const result = await sendChatMessage(chatId, message);
  return { chatId, messageId: result.id, modUserId };
}

// `/api/mod/*` as the key owner. GET params ride in the query string.
async function modApi(method, path, params) {
  const url = new URL(`${API_URL}/api/mod/${path}`);
  if (method === 'GET')
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(params),
  });
  const text = await response.text();
  if (!response.ok) {
    console.error(`${path} failed: ${response.status} ${text.slice(0, 500)}`);
    process.exit(1);
  }
  return JSON.parse(text);
}

// Format action result
function formatResult(action, user, result, options = {}) {
  if (options.dryRun) {
    let output = `[DRY RUN] Would ${action}:\n`;
    output += `User: ${user.username} (ID: ${user.id})\n`;

    if (action === 'ban' || action === 'contest-ban') {
      output += `Action: ${options.setTo ? 'BAN' : 'UNBAN'}${action === 'contest-ban' ? ' from contests' : ''}\n`;
      if (options.reasonCode) output += `Reason: ${options.reasonCode}\n`;
      if (options.message) output += `Message: ${options.message}\n`;
    } else if (action === 'mute') {
      output += `Action: ${options.setTo ? 'MUTE' : 'UNMUTE'}\n`;
    } else if (action === 'leaderboard') {
      output += `Action: ${options.eligible ? 'INCLUDE' : 'EXCLUDE'} from leaderboards\n`;
    } else if (action === 'remove-content') {
      output += `Action: Remove all content\n`;
    }

    return output;
  }

  let output = `Action: ${action.toUpperCase()}\n`;
  output += `User: ${user.username} (ID: ${user.id})\n`;
  output += `Success: Yes\n`;

  // "Now" is what the server returned, never the inverse of the lookup: the lookup can read a lagged
  // replica, and then its inverse names the opposite of what the toggle actually did.
  const now = (field, on, off) =>
    result && field in result ? (result[field] ? on : off) : 'Unknown (re-check the user)';
  // `changed: false` means the account was already in the asked-for state and nothing was written.
  if (['ban', 'mute', 'contest-ban'].includes(action))
    output += `Changed: ${result?.changed === false ? 'No (already in that state)' : 'Yes'}\n`;
  if (action === 'ban') {
    output += `Previous: ${user.bannedAt ? 'Banned' : 'Not Banned'}\n`;
    output += `Now: ${now('bannedAt', 'Banned', 'Not Banned')}\n`;
    if (options.reasonCode) output += `Reason: ${options.reasonCode}\n`;
  } else if (action === 'contest-ban') {
    const banned = typeof result?.after === 'boolean' ? result.after : null;
    output += `Now: ${
      banned === null ? 'Unknown (re-check the user)' : banned ? 'Participation-banned' : 'Not participation-banned'
    }\n`;
  } else if (action === 'mute') {
    output += `Previous: ${user.muted ? 'Muted' : 'Not Muted'}\n`;
    output += `Now: ${now('muted', 'Muted', 'Not Muted')}\n`;
  } else if (action === 'leaderboard') {
    output += `Previous: ${user.excludeFromLeaderboards ? 'Excluded' : 'Eligible'}\n`;
    output += `Now: ${options.eligible ? 'Eligible' : 'Excluded'}\n`;
  } else if (action === 'remove-content') {
    output += `All content has been removed\n`;
  }

  return output;
}

async function main() {
  console.error(`Using API: ${API_URL}`);

  switch (command) {
    case 'user': {
      if (!targetInput) {
        console.error('Error: User ID or username required');
        showUsage();
      }
      const user = await lookupUser(targetInput);
      if (jsonOutput) {
        console.log(JSON.stringify(user, null, 2));
      } else {
        console.log(formatUser(user));
      }
      break;
    }

    case 'ban':
    case 'contest-ban': {
      const setTo = parseSetTo(arg2);
      if (!targetInput || setTo === null) {
        console.error(`Error: User ID or username and true|false required (${command} <user> <true|false>)`);
        showUsage();
      }
      if (reasonCode && !BAN_REASONS.includes(reasonCode)) {
        console.error(`Error: Invalid reason code. Valid codes: ${BAN_REASONS.join(', ')}`);
        process.exit(1);
      }
      if (command === 'contest-ban' && !internalNotes?.trim()) {
        console.error('Error: contest-ban requires --internal <reason>');
        process.exit(1);
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      if (dryRun) {
        console.log(formatResult(command, user, null, { dryRun, setTo, reasonCode, message: messageText }));
        break;
      }

      const result = await setBan(user.id, setTo, {
        contest: command === 'contest-ban',
        reasonCode,
        message: messageText,
        internal: internalNotes,
      });

      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatResult(command, user, result, { reasonCode }));
      }
      break;
    }

    case 'mute': {
      const setTo = parseSetTo(arg2);
      if (!targetInput || setTo === null) {
        console.error('Error: User ID or username and true|false required (mute <user> <true|false>)');
        showUsage();
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      if (dryRun) {
        console.log(formatResult('mute', user, null, { dryRun, setTo }));
        break;
      }

      const result = await setMute(user.id, setTo);

      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatResult('mute', user, result));
      }
      break;
    }

    case 'leaderboard': {
      if (!targetInput || !arg2) {
        console.error('Error: User ID/username and true/false required');
        showUsage();
      }

      const eligible = arg2.toLowerCase() === 'true';
      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      if (dryRun) {
        console.log(formatResult('leaderboard', user, null, { dryRun, eligible }));
        break;
      }

      const result = await setLeaderboardEligibility(user.id, eligible);

      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatResult('leaderboard', user, result, { eligible }));
      }
      break;
    }

    case 'remove-content': {
      if (!targetInput) {
        console.error('Error: User ID or username required');
        showUsage();
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      if (dryRun) {
        console.log(formatResult('remove-content', user, null, { dryRun }));
        break;
      }

      const result = await removeAllContent(user.id);

      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatResult('remove-content', user, result));
      }
      break;
    }

    case 'dm': {
      if (!targetInput) {
        console.error('Error: User ID or username required');
        showUsage();
      }
      if (!messageText) {
        console.error('Error: --message is required for dm command');
        console.error('Usage: node query.mjs dm <id|username> --message "Your message here"');
        process.exit(1);
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      if (dryRun) {
        console.log(`[DRY RUN] Would send DM${asSelf ? ' from your account' : ' as Civitai Moderation'}:`);
        console.log(`To: ${user.username} (ID: ${user.id})`);
        console.log(`Message: ${messageText}`);
        break;
      }

      if (!asSelf) {
        const key = idempotencyKey ?? `dm-${randomUUID()}`;
        // Printed before sending: if the response is lost, rerun with --key and it sends at most once.
        if (!jsonOutput) console.log(`Idempotency key: ${key}`);
        const sent = await modApi('POST', 'user/message-as-civitai', {
          userId: user.id,
          message: messageText,
          idempotencyKey: key,
        });
        if (jsonOutput) {
          console.log(
            JSON.stringify(
              { ...sent, idempotencyKey: key, user: { id: user.id, username: user.username } },
              null,
              2
            )
          );
        } else {
          console.log(
            `Action: MESSAGE SENT AS CIVITAI MODERATION${sent.deduped ? ' (already sent with this key)' : ''}`
          );
          console.log(`To: ${user.username} (ID: ${user.id})`);
          console.log(`Chat ID: ${sent.chatId}`);
          console.log(`Message ID: ${sent.messageId}`);
        }
        break;
      }

      const dmResult = await sendDm(user.id, messageText);

      if (jsonOutput) {
        console.log(JSON.stringify({ ...dmResult, user: { id: user.id, username: user.username } }, null, 2));
      } else {
        console.log(`Action: DM SENT`);
        console.log(`To: ${user.username} (ID: ${user.id})`);
        console.log(`Chat ID: ${dmResult.chatId}`);
        console.log(`Message ID: ${dmResult.messageId}`);
        console.log(`Success: Yes`);
      }
      break;
    }

    case 'inbox': {
      const { threads } = await modApi('GET', 'messages/inbox', { awaitingOnly: !allThreads, limit: 100 });
      if (jsonOutput) {
        console.log(JSON.stringify(threads, null, 2));
        break;
      }
      if (!threads.length) console.log(allThreads ? 'No threads.' : 'Nothing awaiting a reply.');
      for (const t of threads) {
        const claim = t.claimedBy ? ` [claimed by ${t.claimedByUsername ?? t.claimedBy}]` : '';
        console.log(`${t.lastMessageAt}  ${t.username ?? '#' + t.userId} (${t.userId})${claim}`);
        console.log(`  ${t.lastMessageFromCivitai ? 'Civitai' : 'User'}: ${t.lastMessage.slice(0, 200)}`);
      }
      break;
    }

    case 'thread': {
      if (!targetInput) {
        console.error('Usage: node query.mjs thread <id|username>');
        process.exit(1);
      }
      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }
      const thread = await modApi('GET', 'messages/thread', { userId: user.id });
      if (jsonOutput) {
        console.log(JSON.stringify(thread, null, 2));
        break;
      }
      if (!thread.chatId) {
        console.log(`No Civitai Moderation thread with ${user.username}.`);
        break;
      }
      if (thread.claim)
        console.log(`Claimed by ${thread.claim.username ?? thread.claim.moderatorId} until ${thread.claim.expiresAt}`);
      for (const m of thread.messages) {
        const who = m.fromCivitai ? `Civitai (${m.sentByUsername ?? 'unknown'})` : user.username;
        console.log(`${m.createdAt}  ${who}: ${m.content}`);
      }
      break;
    }

    case 'reprocess-order': {
      if (!targetInput) {
        console.error('Error: NowPayments payment ID required');
        console.error('Usage: node query.mjs reprocess-order <paymentId> [--reason nowpayments|coinbase]');
        process.exit(1);
      }

      const provider = reasonCode || 'nowpayments';

      if (dryRun) {
        console.log(`[DRY RUN] Would reprocess order:`);
        console.log(`Provider: ${provider}`);
        console.log(`Payment ID: ${targetInput}`);
        break;
      }

      console.error(`Reprocessing ${provider} order ${targetInput}...`);
      const reprocessUrl = `${API_URL}/api/mod/reprocess-order?provider=${encodeURIComponent(provider)}&orderId=${encodeURIComponent(targetInput)}`;
      const reprocessResponse = await fetch(reprocessUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
        },
      });

      if (!reprocessResponse.ok) {
        const errorText = await reprocessResponse.text();
        let errorMsg = `Reprocess failed: ${reprocessResponse.status}`;
        try {
          const errorData = JSON.parse(errorText);
          errorMsg = errorData.error || errorMsg;
        } catch {
          errorMsg += `: ${errorText.slice(0, 200)}`;
        }
        console.error(errorMsg);
        process.exit(1);
      }

      const reprocessResult = await reprocessResponse.json();
      if (jsonOutput) {
        console.log(JSON.stringify(reprocessResult, null, 2));
      } else {
        console.log(`Action: REPROCESS ORDER`);
        console.log(`Provider: ${provider}`);
        console.log(`Payment ID: ${targetInput}`);
        console.log(`User ID: ${reprocessResult.userId || 'N/A'}`);
        console.log(`Buzz Credited: ${reprocessResult.buzzAmount || 0}`);
        console.log(`Transaction ID: ${reprocessResult.transactionId || 'N/A'}`);
        console.log(`Success: Yes`);
      }
      break;
    }

    case 'creator-program-ban': {
      // Sets or clears only the BannedCreatorProgram onboarding bit, through
      // /api/mod/user/creator-program-ban (audited; a repeat call changes nothing).
      if (!targetInput || !['set', 'clear'].includes(arg2) || !internalNotes) {
        console.error('Usage: node query.mjs creator-program-ban <id|username> <set|clear> --internal "<reason>" [--gate <ref>]');
        process.exit(1);
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      const body = { userId: user.id, action: arg2, reason: internalNotes, ...(gateRef ? { gateRef } : {}) };
      if (dryRun) {
        console.log(`[DRY RUN] Would POST ${API_URL}/api/mod/user/creator-program-ban`);
        console.log(JSON.stringify(body, null, 2));
        break;
      }

      const response = await fetch(`${API_URL}/api/mod/user/creator-program-ban`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) {
        console.error(`creator-program-ban failed: ${response.status} ${text.slice(0, 500)}`);
        process.exit(1);
      }

      const result = JSON.parse(text);
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Action: CREATOR PROGRAM BAN ${arg2.toUpperCase()}`);
        console.log(`User: ${user.username} (${user.id})`);
        console.log(`Onboarding: ${result.before} -> ${result.after}`);
        console.log(`Changed: ${result.changed ? 'Yes' : 'No (already in that state; still audited)'}`);
      }
      break;
    }

    case 'end-buzz-membership': {
      if (!targetInput || !internalNotes) {
        console.error('Usage: node query.mjs end-buzz-membership <id|username> --internal "<reason>" [--dry-run]');
        process.exit(1);
      }

      const user = await lookupUser(targetInput);
      if (!user) {
        console.error('Error: User not found');
        process.exit(1);
      }

      const body = { userId: user.id, reason: internalNotes };
      if (dryRun) {
        console.log(`[DRY RUN] Would POST ${API_URL}/api/mod/user/buzz-membership-end`);
        console.log(JSON.stringify(body, null, 2));
        break;
      }

      const response = await fetch(`${API_URL}/api/mod/user/buzz-membership-end`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) {
        console.error(`end-buzz-membership failed: ${response.status} ${text.slice(0, 500)}`);
        process.exit(1);
      }

      const result = JSON.parse(text);
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Action: END BUZZ MEMBERSHIP`);
        console.log(`User: ${user.username} (${user.id})`);
        console.log(`Subscription: ${result.subscriptionId} (${result.productId})`);
        console.log(`Was: ${result.previousStatus}, paid through ${result.currentPeriodEnd}`);
        console.log(`Ended: ${result.endedAt}`);
        if (!result.freshdeskSynced) console.log('Freshdesk contact NOT updated; its tier is stale.');
      }
      break;
    }

    default:
      console.error(`Unknown command: ${command}`);
      showUsage();
  }
}

run(main);
