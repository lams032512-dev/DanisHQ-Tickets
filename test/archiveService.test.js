const test = require('node:test');
const assert = require('node:assert');

process.env.DISCORD_TOKEN ??= 'test-token';
process.env.CATEGORY_ID ??= 'test-category';

const archive = require('../src/services/archiveService');

const FORUM_TAGS = [
  { id: 'tag-1', name: 'Open', moderated: false },
  { id: 'tag-2', name: 'Closed', moderated: false },
  { id: 'tag-3', name: 'Deleted', moderated: false },
  { id: 'tag-4', name: 'Feedback', moderated: false }
];

test('matchTagIds matches tags case-insensitively and ignores missing ones', () => {
  assert.deepEqual(archive.matchTagIds(FORUM_TAGS, ['open', 'deleted']), ['tag-1', 'tag-3']);
});

test('matchTagIds returns an empty list when the forum has no matching tags', () => {
  assert.deepEqual(archive.matchTagIds(FORUM_TAGS, ['Solved']), []);
  assert.deepEqual(archive.matchTagIds([], ['Open']), []);
  assert.deepEqual(archive.matchTagIds(null, ['Open']), []);
});

test('ticketPostName formats open, closed and deleted posts', () => {
  const ticket = { number: 42, userName: 'alice' };
  assert.strictEqual(archive.ticketPostName(ticket), '#0042 · alice');
  assert.strictEqual(archive.ticketPostName(ticket, { closed: true }), '#0042 · alice — closed');
  assert.strictEqual(archive.ticketPostName(ticket, { deleted: true }), '#0042 · alice — deleted');
});

test('ticketPostName falls back to the user id when no username is known', () => {
  assert.strictEqual(archive.ticketPostName({ number: 7, userId: 'user-1' }), '#0007 · user-1');
});
