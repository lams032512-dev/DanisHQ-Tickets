const { ChannelType } = require('discord.js');

const config = require('../config');
const store = require('../store/ticketStore');
const embeds = require('../utils/embeds');
const logger = require('../utils/logger');

const SERVER_LOG_THREAD_NAME = 'Server Log';
const SERVER_LOG_META_KEY = 'serverLogThreadId';

const TAG_NAMES = {
  open: 'Open',
  closed: 'Closed',
  deleted: 'Deleted',
  feedback: 'Feedback'
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Matches forum tags by name, case-insensitively, returning the channel's
// own tag ids in channel order. Unknown names are silently ignored so the
// bot works with any tag setup (or none at all).
function matchTagIds(availableTags, wantedNames) {
  const wanted = new Set(wantedNames.map((name) => String(name).toLowerCase()));

  return (availableTags ?? [])
    .filter((tag) => wanted.has(String(tag?.name ?? '').toLowerCase()))
    .map((tag) => tag.id);
}

function ticketPostName(ticket, { closed = false, deleted = false } = {}) {
  const label = embeds.ticketNumberLabel(ticket.number);
  const who = ticket.userName ?? ticket.userTag ?? ticket.userId ?? 'unknown';
  const suffix = deleted ? ' — deleted' : closed ? ' — closed' : '';

  return `${label} · ${who}${suffix}`.slice(0, 100);
}

// ---------------------------------------------------------------------------
// Discord-facing helpers
// ---------------------------------------------------------------------------

let cachedForum = null;

// Resolves and validates the configured forum channel once per process.
// A null result (not configured, wrong type, unreachable) disables all
// archiving cleanly instead of spamming warnings on every event.
async function getForum(client) {
  if (cachedForum !== null) return cachedForum;

  if (!config.archiveForumId) return null;

  const forum = await client.channels.fetch(config.archiveForumId).catch((error) => {
    logger.warn('Could not fetch ARCHIVE_FORUM_ID.', error);
    return null;
  });

  if (!forum || forum.type !== ChannelType.GuildForum) {
    logger.error('ARCHIVE_FORUM_ID does not point to a forum channel; archiving is disabled.');
    cachedForum = null;
    return null;
  }

  cachedForum = forum;
  return forum;
}

async function fetchThread(client, threadId) {
  if (!threadId) return null;

  const thread = await client.channels.fetch(threadId).catch(() => null);
  return thread && thread.isThread() ? thread : null;
}

// Creates the forum post for a fresh ticket and remembers its id. Best-effort
// by design: archiving must never break ticket creation.
async function openTicketPost(client, ticket, user, member = null) {
  try {
    const forum = await getForum(client);
    if (!forum) return null;

    const resolvedMember = member ?? (await forum.guild.members.fetch(ticket.userId).catch(() => null));

    const post = await forum.threads.create({
      name: ticketPostName({ number: ticket.number, userName: user.username ?? user.id }),
      message: { embeds: [embeds.caseFileEmbed(ticket, user, resolvedMember)] },
      appliedTags: matchTagIds(forum.availableTags, [TAG_NAMES.open]),
      reason: `ModMail ticket ${embeds.ticketNumberLabel(ticket.number)} opened`
    });

    store.updateTicket(ticket.userId, { forumPostId: post.id });
    ticket.forumPostId = post.id;

    return post;
  } catch (error) {
    logger.warn('Could not open the forum archive post for the ticket.', error);
    return null;
  }
}

// Posts a ticket-scoped event into the ticket's own forum post.
async function postTicketEvent(client, ticket, embed) {
  try {
    const thread = await fetchThread(client, ticket?.forumPostId);
    if (!thread) return null;

    return await thread.send({ embeds: [embed] });
  } catch (error) {
    logger.warn('Could not post a ticket event to the forum archive.', error);
    return null;
  }
}

// Finds (or lazily creates) the single "Server Log" thread used for events
// that are not tied to one ticket, e.g. blacklist changes. The id survives
// restarts via the meta table; if it disappears the thread is recreated.
async function ensureServerLogThread(client, forum) {
  const knownId = store.getMeta(SERVER_LOG_META_KEY);
  const known = await fetchThread(client, knownId);

  if (known && known.parentId === forum.id) return known;

  const active = await forum.threads.fetchActive().catch(() => null);
  const existing = active?.threads?.find(
    (thread) => thread.name.toLowerCase() === SERVER_LOG_THREAD_NAME.toLowerCase()
  );

  if (existing) {
    store.setMeta(SERVER_LOG_META_KEY, existing.id);
    return existing;
  }

  const post = await forum.threads.create({
    name: SERVER_LOG_THREAD_NAME,
    message: {
      embeds: [embeds.systemEmbed('Server-wide ModMail events (blacklist changes and similar) are recorded here.')]
    },
    reason: 'ModMail server log thread'
  });

  store.setMeta(SERVER_LOG_META_KEY, post.id);
  logger.info(`Created the "${SERVER_LOG_THREAD_NAME}" thread in the forum archive.`);

  return post;
}

// Posts a global (non-ticket) event into the persistent server-log thread.
async function postGlobalEvent(client, embed) {
  try {
    const forum = await getForum(client);
    if (!forum) return null;

    const thread = await ensureServerLogThread(client, forum);
    if (!thread) return null;

    return await thread.send({ embeds: [embed] });
  } catch (error) {
    logger.warn('Could not post a global event to the forum archive.', error);
    return null;
  }
}

// Finalizes a ticket's forum post: renames it, swaps the Open tag for
// Closed/Deleted, and posts the close embed with the staff transcript.
async function closeTicketPost(client, ticket, { userName, reason, closedByTag, deleted = false, attachment = null, embed = null } = {}) {
  try {
    const thread = await fetchThread(client, ticket?.forumPostId);
    if (!thread) return null;

    const nextName = ticketPostName(
      { number: ticket.number, userName: userName ?? ticket.userId },
      { closed: !deleted, deleted }
    );
    await thread.setName(nextName).catch(() => {});

    const forum = thread.parent;
    const desiredTag = deleted ? TAG_NAMES.deleted : TAG_NAMES.closed;
    const desired = matchTagIds(forum?.availableTags, [desiredTag]);
    if (desired.length) await thread.setAppliedTags(desired).catch(() => {});

    return await thread.send({
      embeds: [embed ?? embeds.closeEmbed({ ticket, reason, closedByTag })],
      files: attachment ? [attachment] : []
    });
  } catch (error) {
    logger.warn('Could not finalize the forum archive post.', error);
    return null;
  }
}

// Adds a tag (e.g. Feedback) to a closed ticket's post without dropping
// the tags already applied to it.
async function addTagToTicketPost(client, ticket, tagName) {
  try {
    const thread = await fetchThread(client, ticket?.forumPostId);
    const forum = thread?.parent;

    if (!forum?.availableTags) return;

    const tagId = matchTagIds(forum.availableTags, [tagName])[0];
    if (!tagId) return;

    const current = Array.isArray(thread.appliedTags) ? thread.appliedTags : [];
    if (current.includes(tagId)) return;

    await thread.setAppliedTags([...current, tagId]);
  } catch (error) {
    logger.warn('Could not update tags on the forum archive post.', error);
  }
}

module.exports = {
  matchTagIds,
  ticketPostName,
  getForum,
  openTicketPost,
  postTicketEvent,
  postGlobalEvent,
  closeTicketPost,
  addTagToTicketPost
};
