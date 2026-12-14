import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';

const databaseId = 'ai-studio-e316c560-bff4-411c-9095-0c6d6acbe77f';
const projectId = 'demo-chatflow-rules-test';
let environment: RulesTestEnvironment;
let chatId: string;

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: '127.0.0.1',
      port: 8080,
      rules: await readFile(new URL('../firestore.rules', import.meta.url), 'utf8'),
    },
    storage: {
      host: '127.0.0.1',
      port: 9199,
      rules: await readFile(new URL('../storage.rules', import.meta.url), 'utf8'),
    },
  });
});

beforeEach(async () => {
  await environment.clearFirestore();
  chatId = `chat_${crypto.randomUUID().replaceAll('-', '')}`;
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    await database.doc(`chats/${chatId}`).set({
      chatId,
      participants: ['alice', 'bob'],
      type: 'one-to-one',
      createdAt: new Date(),
    });
    await database.doc(`chats/${chatId}/messages/original`).set({
      messageId: 'original',
      chatId,
      senderId: 'alice',
      text: 'Original message',
      type: 'text',
      timestamp: new Date(),
      status: 'sent',
    });
  });
  await seedStorageChat(chatId);
});

after(async () => {
  await environment?.clearStorage();
  await environment?.cleanup();
});

test('only conversation participants can read a chat and its messages', async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const outsider = environment.authenticatedContext('mallory', { email_verified: true }).firestore();

  await assertSucceeds(alice.doc(`chats/${chatId}`).get());
  await assertSucceeds(alice.collection(`chats/${chatId}/messages`).get());
  await assertFails(outsider.doc(`chats/${chatId}`).get());
  await assertFails(outsider.collection(`chats/${chatId}/messages`).get());
  await assertFails(environment.unauthenticatedContext().firestore().doc(`chats/${chatId}`).get());
});

test('message history can be read in cursor pages beyond 100 messages', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    const batch = database.batch();

    for (let index = 0; index < 125; index += 1) {
      const messageId = `history_${String(index).padStart(3, '0')}`;
      batch.set(database.doc(`chats/${chatId}/messages/${messageId}`), {
        messageId,
        chatId,
        senderId: 'alice',
        text: `Message ${index}`,
        type: 'text',
        timestamp: new Date(1_700_000_000_000 + index),
        status: 'sent',
      });
    }

    await batch.commit();
  });

  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const messages = alice.collection(`chats/${chatId}/messages`);
  const receivedIds: string[] = [];
  let page = await assertSucceeds(messages.orderBy('timestamp', 'desc').limit(50).get());

  while (!page.empty) {
    receivedIds.push(...page.docs.map((message) => message.id));
    if (page.size < 50) break;
    page = await assertSucceeds(
      messages.orderBy('timestamp', 'desc').startAfter(page.docs[page.docs.length - 1]).limit(50).get(),
    );
  }

  assert.equal(receivedIds.length, 126);
  assert.equal(new Set(receivedIds).size, 126);
  assert.ok(receivedIds.includes('history_000'));
  assert.ok(receivedIds.includes('history_124'));
});

test('private user documents are owner-only while public profiles are safe to discover', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    await database.doc('users/alice').set({
      uid: 'alice',
      displayName: 'Alice',
      isOnline: true,
      lastSeen: new Date(),
      email: 'alice@example.com',
      fcmTokens: ['private-token'],
    });
    await database.doc('public_profiles/alice').set({
      uid: 'alice',
      displayName: 'Alice',
      photoURL: '',
      isOnline: true,
      lastSeen: new Date(),
    });
  });

  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const bob = environment.authenticatedContext('bob', { email_verified: true }).firestore();

  await assertSucceeds(alice.doc('users/alice').get());
  await assertFails(bob.doc('users/alice').get());
  await assertFails(bob.collection('users').get());
  await assertSucceeds(bob.doc('public_profiles/alice').get());
  await assertFails(bob.doc('public_profiles/alice').update({ email: 'leak@example.com' }));
});

test('participants can create messages, but outsiders cannot', async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const outsider = environment.authenticatedContext('mallory', { email_verified: true }).firestore();
  const message = {
    messageId: 'new-message',
    chatId,
    senderId: 'alice',
    text: 'A new message',
    type: 'text',
    timestamp: firebase.firestore.FieldValue.serverTimestamp(),
    status: 'sent',
  };

  await assertSucceeds(alice.doc(`chats/${chatId}/messages/new-message`).set(message));
  await assertFails(outsider.doc(`chats/${chatId}/messages/outsider-message`).set({
    ...message,
    messageId: 'outsider-message',
    senderId: 'mallory',
  }));
});

test('a chat can be created with its final document ID and cannot claim another ID', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('public_profiles/bob').set({
      uid: 'bob',
      displayName: 'Bob',
      photoURL: '',
      isOnline: true,
      lastSeen: new Date(),
    });
  });

  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const id = `direct_${crypto.randomUUID().replaceAll('-', '')}`;

  await assertSucceeds(alice.doc(`chats/${id}`).set({
    chatId: id,
    participants: ['alice', 'bob'],
    type: 'one-to-one',
    unreadCount: {},
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }));
  await assertFails(alice.doc(`chats/${id}_wrong`).set({
    chatId: id,
    participants: ['alice', 'bob'],
    type: 'one-to-one',
    unreadCount: {},
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }));
});

test('direct chats respect the recipient direct-message privacy setting', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('public_profiles/bob').set({
      uid: 'bob',
      displayName: 'Bob',
      photoURL: '',
      isOnline: false,
      lastSeen: new Date(),
      privacySettings: { allowDirectMessages: false },
    });
  });

  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  await assertFails(alice.doc('chats/direct_alice_bob').set({
    chatId: 'direct_alice_bob',
    participants: ['alice', 'bob'],
    type: 'one-to-one',
    unreadCount: {},
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }));
});

test('recipients can advance delivery and read states without sender escalation', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc(`chats/${chatId}`).update({
      lastMessage: {
        senderId: 'alice',
        text: 'A new message',
        timestamp: new Date(),
        status: 'sent',
      },
    });
  });

  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const bob = environment.authenticatedContext('bob', { email_verified: true }).firestore();
  const messagePath = `chats/${chatId}/messages/original`;
  const chatPath = `chats/${chatId}`;

  await assertFails(alice.doc(messagePath).update({ status: 'delivered' }));
  await assertSucceeds(bob.doc(messagePath).update({ status: 'delivered' }));
  await assertFails(alice.doc(messagePath).update({ status: 'read' }));
  await assertSucceeds(bob.doc(messagePath).update({ status: 'read' }));

  await assertSucceeds(bob.doc(chatPath).update({ 'lastMessage.status': 'delivered' }));
  await assertSucceeds(bob.doc(chatPath).update({ 'lastMessage.status': 'read' }));
  await assertFails(alice.doc(chatPath).update({ 'lastMessage.status': 'delivered' }));
});

test('only the message sender can edit or delete their message', async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const bob = environment.authenticatedContext('bob', { email_verified: true }).firestore();
  const message = alice.doc(`chats/${chatId}/messages/original`);

  await assertFails(bob.doc(`chats/${chatId}/messages/original`).update({
    text: 'Changed by another participant',
    isEdited: true,
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  }));
  await assertSucceeds(message.update({
    text: 'Edited by the sender',
    isEdited: true,
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  }));
  await assertFails(bob.doc(`chats/${chatId}/messages/original`).delete());
  await assertSucceeds(message.delete());
});

test('participants can only create or change their own message reactions', async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();
  const bob = environment.authenticatedContext('bob', { email_verified: true }).firestore();
  const message = alice.doc(`chats/${chatId}/messages/original`);
  const bobMessage = bob.doc(`chats/${chatId}/messages/original`);
  const reaction = {
    emoji: '👍',
    userId: 'alice',
    timestamp: firebase.firestore.FieldValue.serverTimestamp(),
  };

  await assertSucceeds(message.update({ reactionsByUser: { alice: reaction } }));
  await assertFails(bobMessage.update({
    reactionsByUser: { alice: { ...reaction, emoji: '🔥' } },
  }));
  const aliceReaction = (await message.get()).data()?.reactionsByUser.alice;
  const bobReaction = {
    emoji: '❤️',
    userId: 'bob',
    timestamp: firebase.firestore.FieldValue.serverTimestamp(),
  };
  await assertSucceeds(bobMessage.update({
    reactionsByUser: {
      alice: aliceReaction,
      bob: bobReaction,
    },
  }));
  const savedBobReaction = (await message.get()).data()?.reactionsByUser.bob;
  await assertSucceeds(message.update({
    reactionsByUser: { alice: null, bob: savedBobReaction },
  }));
});

test(`conversation access cannot be granted by a participant's client update`, async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).firestore();

  await assertFails(alice.doc(`chats/${chatId}`).update({
    participants: ['alice', 'bob', 'mallory'],
  }));
});

test('chat attachments are restricted to participants and validated on upload', async () => {
  const alice = environment.authenticatedContext('alice', { email_verified: true }).storage();
  const bob = environment.authenticatedContext('bob', { email_verified: true }).storage();
  const outsider = environment.authenticatedContext('mallory', { email_verified: true }).storage();
  const attachmentPath = `chats/${chatId}/alice/attachment.png`;
  const attachment = alice.ref(attachmentPath);

  await assertSucceeds(attachment.put(new Uint8Array([137, 80, 78, 71]), {
    contentType: 'image/png',
  }).then(() => undefined));
  await assertSucceeds(attachment.getMetadata());
  await assertFails(outsider.ref(attachmentPath).getMetadata());
  await assertFails(bob.ref(`chats/${chatId}/alice/other.png`).put(new Uint8Array([1]), {
    contentType: 'image/png',
  }).then(() => undefined));
  await assertFails(bob.ref(`chats/${chatId}/bob/invalid.txt`).put(new Uint8Array([1]), {
    contentType: 'text/plain',
  }).then(() => undefined));
});

async function seedStorageChat(id: string): Promise<void> {
  const response = await fetch(
    `http://127.0.0.1:8080/v1/projects/${projectId}/databases/${databaseId}/documents/chats/${id}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer owner',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          chatId: { stringValue: id },
          participants: {
            arrayValue: { values: [{ stringValue: 'alice' }, { stringValue: 'bob' }] },
          },
          type: { stringValue: 'one-to-one' },
          createdAt: { timestampValue: new Date().toISOString() },
        },
      }),
    },
  );

  assert.equal(response.ok, true, `Failed to seed Storage rules fixture: ${await response.text()}`);
}
