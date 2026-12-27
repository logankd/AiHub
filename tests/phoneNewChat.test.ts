import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPhoneFolderSuggestions, labelForFolder, normalizeFolderInput, pickPhoneDefaultFolder } from '../src/web/phone/phoneNewChatHelpers.ts';

test('normalizeFolderInput_QuotedAndPadded_TrimsAndUnquotes', () => {
  assert.equal(normalizeFolderInput('  "C:\\Users\\logan\\Repos\\AiHub"  '), 'C:\\Users\\logan\\Repos\\AiHub');
  assert.equal(normalizeFolderInput(' C:\\Repos\\App '), 'C:\\Repos\\App');
});

test('labelForFolder_WindowsAndPosixPaths_ReturnsBasename', () => {
  assert.equal(labelForFolder('C:\\Users\\logan\\Repos\\AiHub\\'), 'AiHub');
  assert.equal(labelForFolder('/home/logan/projects/demo/'), 'demo');
  assert.equal(labelForFolder('C:\\'), 'C:');
});

test('buildPhoneFolderSuggestions_DuplicatesAndCap_DeduplicatesInPriorityOrder', () => {
  const suggestions = buildPhoneFolderSuggestions({
    defaultFolder: 'C:\\Repos\\One',
    serverFolders: ['C:\\Repos\\Two', 'C:\\Repos\\One'],
    chatFolders: ['C:\\Repos\\Three', 'C:\\Repos\\Four'],
    recentFolders: ['C:\\Repos\\Five', 'C:\\Repos\\Six', 'C:\\Repos\\Seven', 'C:\\Repos\\Eight', 'C:\\Repos\\Nine'],
  });

  assert.deepEqual(suggestions, [
    'C:\\Repos\\One',
    'C:\\Repos\\Two',
    'C:\\Repos\\Three',
    'C:\\Repos\\Four',
    'C:\\Repos\\Five',
    'C:\\Repos\\Six',
    'C:\\Repos\\Seven',
    'C:\\Repos\\Eight',
  ]);
});

test('pickPhoneDefaultFolder_MissingHigherPriority_FallsBackInOrder', () => {
  assert.equal(
    pickPhoneDefaultFolder({
      serverDefaultFolder: 'C:\\Shell',
      lastFolder: 'C:\\Last',
      chatFolders: ['C:\\Chat'],
      serverFolders: ['C:\\Server'],
    }),
    'C:\\Shell',
  );
  assert.equal(
    pickPhoneDefaultFolder({
      serverDefaultFolder: '',
      lastFolder: 'C:\\Last',
      chatFolders: ['C:\\Chat'],
      serverFolders: ['C:\\Server'],
    }),
    'C:\\Last',
  );
  assert.equal(
    pickPhoneDefaultFolder({
      serverDefaultFolder: '',
      lastFolder: '',
      chatFolders: ['C:\\Chat'],
      serverFolders: ['C:\\Server'],
    }),
    'C:\\Chat',
  );
  assert.equal(
    pickPhoneDefaultFolder({
      serverDefaultFolder: '',
      lastFolder: '',
      chatFolders: [],
      serverFolders: ['C:\\Server'],
    }),
    'C:\\Server',
  );
  assert.equal(
    pickPhoneDefaultFolder({
      serverDefaultFolder: '',
      lastFolder: '',
      chatFolders: [],
      serverFolders: [],
    }),
    '',
  );
});
