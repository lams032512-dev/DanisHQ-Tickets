const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate the store singleton from the real database: env vars set here win
// over .env because dotenv does not override existing values.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbot-store-test-'));
process.env.DISCORD_TOKEN ??= 'test-token';
process.env.CATEGORY_ID ??= 'test-category';
process.env.DB_FILE = path.join(tempRoot, 'singleton.db');

const { TicketStore } = require('../src/store/ticketStore');

function makeStore(name) {
  return new TicketStore(path.join(tempRoot, name), null);
}

function sampleTicket(store, overrides = {}) {
  return store.createTicket({
    userId: 'user-1',
    channelId: 'channel-1',
    guildId: 'guild-1',
    ...overrides
  });
}

test('created tickets expose a nullable forumPostId', () => {
  const store = makeStore('forum-column.db');
  const ticket = sampleTicket(store);
  assert.strictEqual(ticket.forumPostId, null);
  store.close();
});

test('forumPostId persists across reopen', () => {
  const dbPath = path.join(tempRoot, 'forum-persist.db');
  const store = new TicketStore(dbPath, null);
  sampleTicket(store);
  store.updateTicket('user-1', { forumPostId: 'thread-1' });
  store.close();

  const reopened = new TicketStore(dbPath, null);
  assert.strictEqual(reopened.getByUserId('user-1').forumPostId, 'thread-1');
  reopened.close();
});

test('closeTicket carries forumPostId into the archive', () => {
  const store = makeStore('forum-archive.db');
  const ticket = sampleTicket(store);
  store.updateTicket('user-1', { forumPostId: 'thread-2' });
  store.closeTicket('user-1', { closedBy: 'staff-1', reason: 'done' });

  const archived = store.getArchive(ticket.number);
  assert.strictEqual(archived.forumPostId, 'thread-2');
  store.close();
});

test('meta helpers round-trip values across reopen', () => {
  const dbPath = path.join(tempRoot, 'meta.db');
  const store = new TicketStore(dbPath, null);

  assert.strictEqual(store.getMeta?.('serverLogThreadId'), null);
  store.setMeta?.('serverLogThreadId', 'thread-9');
  assert.strictEqual(store.getMeta('serverLogThreadId'), 'thread-9');
  store.close();

  const reopened = new TicketStore(dbPath, null);
  assert.strictEqual(reopened.getMeta('serverLogThreadId'), 'thread-9');
  reopened.close();
});
