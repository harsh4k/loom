import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { AUTOMATIONS, missingSetup } from '../src/automations.mjs';
import { latestSlot } from '../src/scheduler.mjs';
import { localDate } from '../src/dates.mjs';
import { getProfile, need, normalizeProfile } from '../src/profile.mjs';

test('tests read the made-up profile, never a real one', () => {
  assert.equal(getProfile().github.user, 'example-dev');
});

test('an empty profile gets safe defaults and every automation reports what it needs', () => {
  const empty = normalizeProfile({ timeZone: 'Not/AZone' });
  assert.ok(empty.timeZone && empty.timeZone !== 'Not/AZone');
  assert.ok(empty.linkedin.folder.endsWith('linkedin'));
  for (const automation of AUTOMATIONS.filter((item) => item.needs?.length)) assert.ok(missingSetup(automation, empty).length > 0, automation.id);
  assert.deepEqual(missingSetup(AUTOMATIONS.find((item) => item.id === 'notion-projects')), []);
  assert.throws(() => need('', 'github.user'), /Set github\.user in config\/profile\.json/);
});

test('cold mail and account contact links are normalized with safe defaults', () => {
  assert.deepEqual(normalizeProfile().coldMail, {
    account: '', area: '', perDay: 15, autoSend: false, contactUrl: '', followUpDays: [3, 7], signature: '',
  });
  const profile = normalizeProfile({
    mail: { accounts: [
      { address: 'studio@example.com', signature: ' My studio ', contactUrl: 'https://studio.example/contact' },
      { address: 'other@example.com', contactUrl: 'http://studio.example' },
    ] },
    coldMail: {
      account: ' STUDIO@EXAMPLE.COM ', area: ' Mumbai ', perDay: 99, autoSend: 'true',
      contactUrl: 'https://Studio.Example/contact', followUpDays: [3, -1, 7, 1.5, 14, 21],
    },
  });
  assert.deepEqual(profile.coldMail, {
    account: 'studio@example.com', area: 'Mumbai', perDay: 50, autoSend: false,
    contactUrl: 'https://studio.example/contact', followUpDays: [3, 7, 14], signature: 'My studio',
  });
  assert.equal(profile.mail.accounts[0].contactUrl, 'https://studio.example/contact');
  assert.equal(profile.mail.accounts[1].contactUrl, '');
  assert.equal(normalizeProfile({ coldMail: { contactUrl: 'https://user:password@example.com' } }).coldMail.contactUrl, '');
  assert.equal(normalizeProfile({ coldMail: { signature: 'a'.repeat(501) } }).coldMail.signature.length, 500);
});

test('reels settings are normalized with safe defaults', () => {
  assert.deepEqual(normalizeProfile().reels, {
    pillars: [], studio: '', handle: '', about: '', voice: '', avoid: '', notionDatabaseId: '',
    footageDir: '', savedExportDir: '', musicFile: '', watchAccounts: [],
  });
  const folders = normalizeProfile({ reels: { footageDir: 'relative/path', savedExportDir: 'X:/Export', watchAccounts: ['@good.one', 'bad handle!', 'good.one'] } }).reels;
  assert.equal(folders.footageDir, '', 'a relative folder is ignored');
  assert.equal(folders.savedExportDir, path.normalize('X:/Export'));
  assert.deepEqual(folders.watchAccounts, ['good.one']);
  assert.equal(normalizeProfile({ reels: { handle: 'bad handle!' } }).reels.handle, '', 'a handle with spaces or symbols is dropped');
  const profile = normalizeProfile({
    reels: {
      studio: ' Test Studio ', handle: '@test.studio', about: ' a small studio ',
      pillars: [' website before/after ', '', 42, 'design tips'],
      voice: ' Direct Indian English. ',
      avoid: ' Hype ',
      notionDatabaseId: ' 99999999-8888-7777-6666-555555555555 ',
    },
  });
  assert.deepEqual(profile.reels, {
    pillars: ['website before/after', 'design tips'],
    studio: 'Test Studio', handle: 'test.studio', about: 'a small studio',
    voice: 'Direct Indian English.',
    avoid: 'Hype',
    notionDatabaseId: '99999999-8888-7777-6666-555555555555',
    footageDir: '', savedExportDir: '', musicFile: '', watchAccounts: [],
  });
});

test('schedules follow the profile time zone, daylight saving included', () => {
  const weekdays8 = { days: [1, 2, 3, 4, 5], time: '08:00' };
  // New York: 08:00 is 12:00 UTC in summer (EDT) and 13:00 UTC in winter (EST).
  assert.equal(latestSlot(weekdays8, new Date('2026-07-07T15:00:00Z'), 'America/New_York').at.toISOString(), '2026-07-07T12:00:00.000Z');
  assert.equal(latestSlot(weekdays8, new Date('2026-12-08T15:00:00Z'), 'America/New_York').at.toISOString(), '2026-12-08T13:00:00.000Z');
  // Just after midnight UTC on a Saturday is still Friday evening in New York.
  assert.deepEqual(latestSlot(weekdays8, new Date('2026-12-12T01:00:00Z'), 'America/New_York').date, '2026-12-11');
  assert.equal(localDate(new Date('2026-12-12T01:00:00Z'), 'America/New_York'), '2026-12-11');
  assert.equal(localDate(new Date('2026-12-11T20:00:00Z'), 'Asia/Kolkata'), '2026-12-12');
});

test('a changed profile file is read again without a restart, and a broken edit keeps the last good one', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { resetProfile } = await import('../src/profile.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-profile-'));
  const file = path.join(dir, 'profile.json');
  const before = process.env.LOOM_PROFILE;
  process.env.LOOM_PROFILE = file;
  try {
    await writeFile(file, JSON.stringify({ name: 'First' }));
    resetProfile();
    assert.equal(getProfile().name, 'First');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(file, JSON.stringify({ name: 'Second', mail: { accounts: [{ address: 'a@b.co' }] } }));
    assert.equal(getProfile().name, 'Second');
    assert.equal(getProfile().mail.accounts[0].address, 'a@b.co');
    await writeFile(file, '{ broken');
    assert.equal(getProfile().name, 'Second', 'a typo mid-edit does not stop the hub');
  } finally {
    process.env.LOOM_PROFILE = before;
    resetProfile();
    await rm(dir, { recursive: true, force: true });
  }
});
