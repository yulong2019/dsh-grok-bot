import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceStore } from '../host/store.js';
import { readRoomPage, searchRoom } from '../host/actions.js';

function makeRoom() {
  const dir = mkdtempSync(join(tmpdir(), 'dgb-archive-'));
  const store = new WorkspaceStore({ id: 'ws', path: dir, title: 'Test' }, () => undefined);
  store.load();
  const sunny = store.createBot({ name: 'Sunny', mode: 'chief' });
  store.updateBot(sunny.id, { sessionId: 'session-sunny' });
  const scout = store.createBot({ name: 'Scout', mode: 'scout' });
  store.updateBot(scout.id, { sessionId: 'session-scout' });
  const group = store.saveGroup({
    name: 'Team',
    members: [sunny.id, scout.id],
    leadBotId: sunny.id,
    responderPolicy: 'primary',
    maxParallel: 2,
    handoffDepth: 1,
  });
  return { store, dir, group, sunnyId: sunny.id, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function post(store, groupId, rows) {
  rows.forEach((row, index) => {
    store.appendRoomMessage(groupId, {
      id: `m${index + 1}`,
      kind: row.kind ?? 'user',
      authorId: row.authorId ?? null,
      text: row.text,
      at: `2026-12-02T0${index}:00:00.000Z`,
    });
  });
}

test('the room window loads every message instead of the newest page', () => {
  const room = makeRoom();
  try {
    post(room.store, room.group.id, Array.from({ length: 90 }, (unused, index) => ({ text: `消息 ${index + 1}` })));
    const page = readRoomPage(room.store, room.group.id, undefined, 0);
    assert.equal(page.messages.length, 90, 'limit 0 returns the whole transcript');
    assert.equal(page.hasMore, false);
    assert.equal(page.messages[0].text, '消息 1');
    const capped = readRoomPage(room.store, room.group.id, undefined, undefined);
    assert.equal(capped.messages.length, 60, 'the legacy page size still works for callers that ask for it');
    assert.equal(capped.hasMore, true);
  } finally {
    room.cleanup();
  }
});

test('a room never archives itself', () => {
  const room = makeRoom();
  try {
    post(room.store, room.group.id, [{ text: '一' }, { text: '二' }]);
    readRoomPage(room.store, room.group.id, undefined, 0);
    searchRoom(room.store, room.group.id, '一', 10);
    assert.deepEqual(room.store.listArchives(room.group.id), [], 'reading a room leaves it untouched');
    assert.equal(room.store.readRoom(room.group.id, 0).length, 2);
  } finally {
    room.cleanup();
  }
});

test('archiving moves the transcript aside and leaves the room empty', () => {
  const room = makeRoom();
  try {
    post(room.store, room.group.id, [{ text: '第一句' }, { text: '第二句' }, { text: '第三句' }]);
    const archive = room.store.archiveRoom(room.group.id);
    assert.equal(archive.count, 3);
    assert.equal(typeof archive.id, 'string');
    assert.equal(archive.from, '2026-12-02T00:00:00.000Z');
    assert.equal(archive.to, '2026-12-02T02:00:00.000Z');
    assert.deepEqual(room.store.readRoom(room.group.id, 0), [], 'the live window starts empty');
    const listed = room.store.listArchives(room.group.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, archive.id);
    const rows = room.store.readArchive(room.group.id, archive.id);
    assert.deepEqual(rows.map((row) => row.text), ['第一句', '第二句', '第三句']);
  } finally {
    room.cleanup();
  }
});

test('archiving an empty room is a no-op', () => {
  const room = makeRoom();
  try {
    const archive = room.store.archiveRoom(room.group.id);
    assert.equal(archive.id, null);
    assert.equal(archive.count, 0);
    assert.deepEqual(room.store.listArchives(room.group.id), []);
  } finally {
    room.cleanup();
  }
});

test('search reaches the live transcript and every archive', () => {
  const room = makeRoom();
  try {
    post(room.store, room.group.id, [{ text: '先看这里的风险' }, { text: '无关内容' }]);
    const archive = room.store.archiveRoom(room.group.id);
    post(room.store, room.group.id, [{ text: '归档之后再说一次风险', kind: 'bot', authorId: room.sunnyId }, { text: '另一个话题' }]);

    const live = searchRoom(room.store, room.group.id, '风险', 10);
    assert.equal(live.total, 2);
    assert.deepEqual(live.hits.map((hit) => hit.archiveId), [null, archive.id]);
    assert.equal(live.hits.some((hit) => hit.archiveId === archive.id), true, 'archived rows stay searchable');
    assert.equal(live.hits.some((hit) => hit.archiveId === null), true, 'live rows are searched too');

    const scoped = searchRoom(room.store, room.group.id, '', 10);
    assert.deepEqual(scoped.hits, []);
  } finally {
    room.cleanup();
  }
});

test('an archive id cannot escape the room directory', () => {
  const room = makeRoom();
  try {
    assert.deepEqual(room.store.readArchive(room.group.id, '../../registry'), []);
    assert.deepEqual(room.store.readArchive(room.group.id, '..'), []);
  } finally {
    room.cleanup();
  }
});
